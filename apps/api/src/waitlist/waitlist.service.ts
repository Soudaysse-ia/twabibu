import { Inject, Injectable, Logger } from '@nestjs/common';
import type { SessionUser } from '../auth/auth.types.js';
import { AvailabilityService } from '../availability/availability.service.js';
import { practitionerName } from '../booking/appointment-view.js';
import { ApiException } from '../common/api-exception.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { emailTemplates } from '../notifications/email-templates.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { canJoinWaitlist, isWorthOffering, WAITLIST_LOOKAHEAD_DAYS, waitlistPrecheck, type WaitlistEndReason } from './waitlist-rules.js';

const TEMPLATE = 'appointment.waitlist_offer';
/** Upper bound per run; the rest is looked at on the next run (every 15 minutes). */
const BATCH_SIZE = 500;

export interface WaitlistRunReport {
  checked: number;
  offered: number;
  ended: number;
}

const entryInclude = {
  appointment: {
    select: {
      id: true,
      status: true,
      startsAt: true,
      agendaId: true,
      motiveId: true,
      patientProfileId: true,
      motive: { select: { cancellationDeadlineHours: true, isActive: true, isOnline: true } },
      agenda: {
        select: {
          onlineBookingEnabled: true,
          practitioner: { select: { title: true, firstName: true, lastName: true, isPublished: true, verificationStatus: true, deletedAt: true } },
          practice: { select: { name: true, addressLine: true, locality: { select: { name: true } } } },
        },
      },
    },
  },
} as const;

/**
 * Waiting list (BOOK-10 for the patient, AGENDA-11 for the practice). The patient asks, from « Mes rendez-vous »,
 * to be told when an earlier time frees up for one of their appointments. The scheduler (every 15 minutes, with the
 * reminders) looks for the first free online time and e-mails a link that moves the appointment.
 */
@Injectable()
export class WaitlistService {
  private readonly logger = new Logger(WaitlistService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: AvailabilityService,
    private readonly notifications: NotificationsService,
    private readonly redis: RedisService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private moveDeadline(startsAt: Date, cancellationDeadlineHours: number): Date {
    return new Date(startsAt.getTime() - cancellationDeadlineHours * 3_600_000);
  }

  /** The appointment can only be moved online when the practitioner and the motive are bookable online. */
  private bookableOnline(a: { motive: { isActive: boolean; isOnline: boolean }; agenda: { onlineBookingEnabled: boolean; practitioner: { isPublished: boolean; verificationStatus: string; deletedAt: Date | null } } }): boolean {
    const p = a.agenda.practitioner;
    return a.motive.isActive && a.motive.isOnline && a.agenda.onlineBookingEnabled && p.isPublished && p.verificationStatus === 'VERIFIED' && !p.deletedAt;
  }

  async join(user: SessionUser, appointmentId: string, now: Date = new Date()) {
    const a = await this.prisma.appointment.findFirst({ where: { id: appointmentId, patientProfileId: user.patientProfileId! }, select: entryInclude.appointment.select });
    if (!a) throw new ApiException('NOT_FOUND', 'Appointment not found');
    const deadline = this.moveDeadline(a.startsAt, a.motive.cancellationDeadlineHours);
    if (!canJoinWaitlist({ status: a.status, startsAt: a.startsAt, moveDeadline: deadline }, now) || !this.bookableOnline(a)) {
      throw new ApiException('CONFLICT', 'This appointment cannot be moved online');
    }
    await this.prisma.waitlistEntry.upsert({
      where: { appointmentId: a.id },
      create: { appointmentId: a.id },
      // Joining again after leaving: a fresh start, but the time already offered is not offered again.
      update: { endedAt: null, endReason: null, offerCount: 0, lastNotifiedAt: null },
    });
    await this.prisma.appointmentEvent.create({ data: { appointmentId: a.id, type: 'WAITLIST_JOINED', actorUserId: user.id } });
    return { active: true };
  }

  async leave(user: SessionUser, appointmentId: string, now: Date = new Date()) {
    const a = await this.prisma.appointment.findFirst({ where: { id: appointmentId, patientProfileId: user.patientProfileId! }, select: { id: true } });
    if (!a) throw new ApiException('NOT_FOUND', 'Appointment not found');
    const { count } = await this.prisma.waitlistEntry.updateMany({ where: { appointmentId: a.id, endedAt: null }, data: { endedAt: now, endReason: 'PATIENT' } });
    if (count) await this.prisma.appointmentEvent.create({ data: { appointmentId: a.id, type: 'WAITLIST_LEFT', actorUserId: user.id } });
    return { active: false };
  }

  private async end(id: string, reason: WaitlistEndReason, now: Date) {
    await this.prisma.waitlistEntry.update({ where: { id }, data: { endedAt: now, endReason: reason } });
  }

  async run(now: Date = new Date()): Promise<WaitlistRunReport> {
    const report: WaitlistRunReport = { checked: 0, offered: 0, ended: 0 };
    const entries = await this.prisma.waitlistEntry.findMany({ where: { endedAt: null }, include: entryInclude, orderBy: { createdAt: 'asc' }, take: BATCH_SIZE });
    for (const e of entries) {
      report.checked++;
      const a = e.appointment;
      const pre = waitlistPrecheck(
        { status: a.status, startsAt: a.startsAt, moveDeadline: this.moveDeadline(a.startsAt, a.motive.cancellationDeadlineHours), offerCount: e.offerCount, lastNotifiedAt: e.lastNotifiedAt },
        now,
      );
      if (pre.action === 'END') {
        await this.end(e.id, pre.reason, now);
        report.ended++;
        continue;
      }
      if (pre.action === 'WAIT' || !this.bookableOnline(a) || !a.patientProfileId) continue;
      try {
        const days = Math.min(WAITLIST_LOOKAHEAD_DAYS, Math.ceil((a.startsAt.getTime() - now.getTime()) / 86_400_000));
        const slot = await this.availability.firstSlot(a.agendaId, a.motiveId, days, { source: 'ONLINE', patientProfileId: a.patientProfileId, now });
        if (!isWorthOffering(slot, a.startsAt, e.lastOfferedSlot)) continue;
        // Two API instances may run at the same time: only one sends this offer.
        const claimed = await this.redis.client.set(`twabibu:waitlist:${e.id}:${slot.toISOString()}`, '1', 'EX', 86_400, 'NX');
        if (claimed !== 'OK') continue;
        const account = await this.prisma.patientProfile.findUnique({ where: { id: a.patientProfileId }, select: { firstName: true, user: { select: { id: true, email: true } } } });
        if (!account?.user.email) continue;
        const practice = a.agenda.practice;
        const manageUrl = `${this.config.APP_URL}/mon-compte/rendez-vous/${a.id}/deplacer?creneau=${encodeURIComponent(slot.toISOString())}`;
        await this.notifications.sendEmail({
          to: account.user.email,
          email: emailTemplates.waitlistOffer({
            firstName: account.firstName,
            practitionerName: practitionerName(a.agenda.practitioner),
            address: `${practice.name}, ${practice.addressLine}, ${practice.locality.name}`,
            startsAt: a.startsAt,
            slotStartsAt: slot,
            manageUrl,
            stopUrl: `${this.config.APP_URL}/mon-compte/rendez-vous#liste-attente-${a.id}`,
          }),
          template: TEMPLATE,
          userId: account.user.id,
          appointmentId: a.id,
        });
        await this.prisma.waitlistEntry.update({ where: { id: e.id }, data: { lastOfferedSlot: slot, lastNotifiedAt: now, offerCount: { increment: 1 } } });
        report.offered++;
      } catch (error) {
        this.logger.error(`Waiting list for appointment ${a.id} failed: ${(error as Error).message}`);
      }
    }
    if (report.offered || report.ended) this.logger.log(`Waiting list: ${report.offered} offers sent, ${report.ended} closed, ${report.checked} checked`);
    return report;
  }
}
