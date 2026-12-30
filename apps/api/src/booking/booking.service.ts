import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { SessionUser } from '../auth/auth.types.js';
import { AvailabilityService } from '../availability/availability.service.js';
import { LOCK_TTL_SECONDS, SlotLockService } from '../availability/slot-locks.js';
import { ApiException } from '../common/api-exception.js';
import { AppointmentMessagesService } from '../notifications/appointment-messages.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { appointmentInclude, toPatientView } from './appointment-view.js';

export interface BookingInput {
  agendaId: string;
  motiveId: string;
  startsAt: Date;
  relativeId?: string;
  newRelative?: { firstName: string; lastName: string; birthDate: string; relationship: string };
  answers?: Record<string, string>;
  instructionsAccepted: true;
  patientMessage?: string;
  shareRecord?: boolean;
}

/** Online booking (SPEC-03): lock the slot, then create the appointment once the patient is signed in. */
@Injectable()
export class BookingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: AvailabilityService,
    private readonly locks: SlotLockService,
    private readonly messages: AppointmentMessagesService,
  ) {}

  private async loadMotive(agendaId: string, motiveId: string) {
    const motive = await this.prisma.motive.findFirst({
      where: { id: motiveId, agendaId, isActive: true, isOnline: true, agenda: { practitioner: { isPublished: true, verificationStatus: 'VERIFIED', deletedAt: null } } },
      include: { agenda: { include: { practitioner: true, practice: { include: { locality: true } } } } },
    });
    if (!motive) throw new ApiException('NOT_FOUND', 'Motive not found');
    return motive;
  }

  async lock(input: { agendaId: string; motiveId: string; startsAt: Date }, bookingSessionId: string, user: SessionUser | null) {
    const motive = await this.loadMotive(input.agendaId, input.motiveId);
    const ctx = { source: 'ONLINE' as const, patientProfileId: user?.patientProfileId, bookingSessionId };
    // Never trust the client: the slot must come out of the engine right now.
    if (!(await this.availability.isBookable(input.agendaId, input.motiveId, input.startsAt, ctx))) {
      throw new ApiException('SLOT_UNAVAILABLE', 'Slot unavailable');
    }
    const endsAt = new Date(input.startsAt.getTime() + motive.durationMinutes * 60_000);
    const acquired = await this.locks.acquire({ ...input, endsAt, sessionId: bookingSessionId });
    if (!acquired) throw new ApiException('SLOT_UNAVAILABLE', 'Slot just taken');
    await this.locks.releaseOthers(input.agendaId, bookingSessionId, input.startsAt);
    return { agendaId: input.agendaId, motiveId: input.motiveId, startsAt: input.startsAt.toISOString(), endsAt: endsAt.toISOString(), expiresInSeconds: LOCK_TTL_SECONDS };
  }

  async unlock(agendaId: string, startsAt: Date, bookingSessionId: string): Promise<void> {
    await this.locks.release(agendaId, startsAt, bookingSessionId);
  }

  async book(input: BookingInput, user: SessionUser, bookingSessionId: string) {
    const profileId = user.patientProfileId!;
    const owner = await this.locks.owner(input.agendaId, input.startsAt);
    if (!owner || owner.sessionId !== bookingSessionId || owner.motiveId !== input.motiveId) {
      throw new ApiException('SLOT_LOCK_EXPIRED', 'Slot is no longer held for you');
    }
    const motive = await this.loadMotive(input.agendaId, input.motiveId);
    const profile = await this.prisma.patientProfile.findUniqueOrThrow({ where: { id: profileId }, include: { user: { select: { phone: true, email: true } } } });

    // Checked before anything is written: a refused booking must not leave a new relative behind.
    if (!(await this.availability.isBookable(input.agendaId, input.motiveId, input.startsAt, { source: 'ONLINE', patientProfileId: profileId, bookingSessionId }))) {
      throw new ApiException(motive.newPatientsAllowed ? 'SLOT_UNAVAILABLE' : 'NEW_PATIENTS_NOT_ACCEPTED', 'Slot unavailable');
    }

    // Who is the appointment for?
    let createdRelativeId: string | null = null;
    let person: { firstName: string; lastName: string; birthDate: Date; relativeId: string | null };
    if (input.relativeId) {
      const relative = await this.prisma.relative.findFirst({ where: { id: input.relativeId, patientProfileId: profileId } });
      if (!relative) throw new ApiException('NOT_FOUND', 'Relative not found');
      person = { ...relative, relativeId: relative.id };
    } else if (input.newRelative) {
      const relative = await this.prisma.relative.create({
        data: { patientProfileId: profileId, ...input.newRelative, birthDate: new Date(`${input.newRelative.birthDate}T00:00:00Z`) },
      });
      createdRelativeId = relative.id;
      person = { ...relative, relativeId: relative.id };
    } else {
      person = { firstName: profile.firstName, lastName: profile.lastName, birthDate: profile.birthDate, relativeId: null };
    }

    try {
      return await this.createAppointment(input, user, bookingSessionId, motive, profile, person);
    } catch (error) {
      // The booking was refused after a new relative was added: take it back, with the practice file made for it.
      if (createdRelativeId) {
        await this.prisma.patientRecord.deleteMany({ where: { relativeId: createdRelativeId, appointments: { none: {} } } });
        await this.prisma.relative.deleteMany({ where: { id: createdRelativeId } });
      }
      throw error;
    }
  }

  private async createAppointment(
    input: BookingInput,
    user: SessionUser,
    bookingSessionId: string,
    motive: Awaited<ReturnType<BookingService['loadMotive']>>,
    profile: { firstName: string; lastName: string; birthDate: Date; user: { phone: string | null; email: string | null } },
    person: { firstName: string; lastName: string; birthDate: Date; relativeId: string | null },
  ) {
    const profileId = user.patientProfileId!;
    const agenda = motive.agenda;
    const organizationId = agenda.practitioner.organizationId;
    // The practice's file for this person (created on first booking, SPEC-06 §2).
    const record =
      (await this.prisma.patientRecord.findFirst({ where: { organizationId, patientProfileId: profileId, relativeId: person.relativeId, deletedAt: null, mergedIntoId: null } })) ??
      (await this.prisma.patientRecord.create({
        data: {
          organizationId,
          patientProfileId: profileId,
          relativeId: person.relativeId,
          firstName: person.firstName,
          lastName: person.lastName,
          birthDate: person.birthDate,
          phone: profile.user.phone,
          email: profile.user.email,
        },
      }));
    if (record.isBlocked) throw new ApiException('BOOKING_BLOCKED', 'Please contact the practice');

    const active = await this.prisma.appointment.count({
      where: { patientRecordId: record.id, agenda: { practitionerId: agenda.practitionerId }, startsAt: { gt: new Date() }, status: { in: ['CONFIRMED', 'PENDING_VALIDATION'] } },
    });
    if (active >= agenda.maxActiveAppointmentsPerPatient) throw new ApiException('TOO_MANY_ACTIVE_APPOINTMENTS', 'Too many upcoming appointments with this practitioner');

    const status = agenda.requiresValidation ? 'PENDING_VALIDATION' : 'CONFIRMED';
    let appointmentId: string;
    try {
      const created = await this.prisma.appointment.create({
        data: {
          agendaId: agenda.id,
          motiveId: motive.id,
          patientRecordId: record.id,
          patientProfileId: profileId,
          relativeId: person.relativeId,
          startsAt: input.startsAt,
          endsAt: new Date(input.startsAt.getTime() + motive.durationMinutes * 60_000),
          status,
          source: 'ONLINE',
          bookedByUserId: user.id,
          answers: input.answers ?? Prisma.JsonNull,
          patientMessage: input.patientMessage ?? null,
          instructionsAcceptedAt: new Date(),
          events: { create: { type: 'BOOKED', actorUserId: user.id, payload: { source: 'ONLINE' } } },
        },
      });
      appointmentId = created.id;
    } catch (error) {
      // 23P01 = exclusion_violation: the database refused an overlapping appointment.
      if (String((error as Error).message).includes('appointment_no_overlap') || String((error as Error).message).includes('23P01')) {
        throw new ApiException('SLOT_UNAVAILABLE', 'Slot just taken');
      }
      throw error;
    }
    await this.locks.release(input.agendaId, input.startsAt, bookingSessionId);

    // Sharing asked at booking: the account holder's own record only (a relative's record is not shared from here).
    if (input.shareRecord && !person.relativeId) {
      const medical =
        (await this.prisma.medicalRecord.findUnique({ where: { patientProfileId: profileId } })) ??
        (await this.prisma.medicalRecord.create({ data: { patientProfileId: profileId } }));
      const existing = await this.prisma.recordConsent.findFirst({ where: { recordId: medical.id, organizationId, revokedAt: null } });
      if (!existing) await this.prisma.recordConsent.create({ data: { recordId: medical.id, organizationId, grantedVia: 'booking' } });
    }

    await this.messages.send(appointmentId, status === 'CONFIRMED' ? 'booked' : 'pending');
    const appointment = await this.prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId }, include: appointmentInclude });
    return toPatientView(appointment);
  }

  /**
   * The patient moves their own appointment (SPEC-03 « Déplacer un rendez-vous », BOOK-08): same practitioner and motive,
   * a new slot held by this booking session, within the motive's cancellation deadline. The old appointment becomes
   * CANCELLED_BY_PATIENT, the new one points to it (`rescheduledFromId`), and a single « déplacé » message goes out.
   */
  async reschedule(user: SessionUser, appointmentId: string, startsAt: Date, bookingSessionId: string) {
    const profileId = user.patientProfileId!;
    const old = await this.prisma.appointment.findFirst({ where: { id: appointmentId, patientProfileId: profileId }, include: appointmentInclude });
    if (!old) throw new ApiException('NOT_FOUND', 'Appointment not found');
    const view = toPatientView(old);
    if (!view.cancellation.allowed) {
      if (old.status !== 'CONFIRMED' && old.status !== 'PENDING_VALIDATION') throw new ApiException('CONFLICT', 'Appointment cannot be moved');
      throw new ApiException('CANCELLATION_DEADLINE_PASSED', 'Online deadline passed', { practicePhone: old.agenda.practice.phone ?? old.agenda.practitioner.organization.phone });
    }
    const owner = await this.locks.owner(old.agendaId, startsAt);
    if (!owner || owner.sessionId !== bookingSessionId || owner.motiveId !== old.motiveId) throw new ApiException('SLOT_LOCK_EXPIRED', 'Slot is no longer held for you');
    if (!(await this.availability.isBookable(old.agendaId, old.motiveId, startsAt, { source: 'ONLINE', patientProfileId: profileId, bookingSessionId }))) {
      throw new ApiException('SLOT_UNAVAILABLE', 'Slot unavailable');
    }
    const agenda = await this.prisma.agenda.findUniqueOrThrow({ where: { id: old.agendaId }, select: { requiresValidation: true } });
    const duration = old.endsAt.getTime() - old.startsAt.getTime();
    let newId: string;
    try {
      newId = await this.prisma.$transaction(async (tx) => {
        await tx.appointment.update({
          where: { id: old.id },
          data: {
            status: 'CANCELLED_BY_PATIENT',
            cancelledAt: new Date(),
            cancellationReason: 'Déplacé en ligne par le patient',
            events: { create: { type: 'RESCHEDULED', actorUserId: user.id, payload: { by: 'PATIENT', to: startsAt.toISOString() } } },
          },
        });
        const created = await tx.appointment.create({
          data: {
            agendaId: old.agendaId,
            motiveId: old.motiveId,
            patientRecordId: old.patientRecordId,
            patientProfileId: profileId,
            relativeId: old.relativeId,
            startsAt,
            endsAt: new Date(startsAt.getTime() + duration),
            status: agenda.requiresValidation ? 'PENDING_VALIDATION' : 'CONFIRMED',
            source: 'ONLINE',
            bookedByUserId: user.id,
            answers: old.answers ?? Prisma.JsonNull,
            patientMessage: old.patientMessage,
            instructionsAcceptedAt: new Date(),
            rescheduledFromId: old.id,
            events: { create: { type: 'BOOKED', actorUserId: user.id, payload: { source: 'ONLINE', rescheduledFrom: old.startsAt.toISOString() } } },
          },
        });
        return created.id;
      });
    } catch (error) {
      if (String((error as Error).message).includes('appointment_no_overlap') || String((error as Error).message).includes('23P01')) throw new ApiException('SLOT_UNAVAILABLE', 'Slot just taken');
      throw error;
    }
    await this.locks.release(old.agendaId, startsAt, bookingSessionId);
    await this.messages.send(newId, 'rescheduled');
    return toPatientView(await this.prisma.appointment.findUniqueOrThrow({ where: { id: newId }, include: appointmentInclude }));
  }
}
