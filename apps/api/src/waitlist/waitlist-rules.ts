import { isWithinSendWindow } from '../notifications/reminder-rules.js';

/**
 * Waiting list (BOOK-10, AGENDA-11). Pure rules, tested in waitlist-rules.test.ts.
 * A patient with an upcoming appointment asks to be told when an earlier time frees up with the same practitioner
 * and motive. Every 15 minutes the scheduler looks for the first free time; when it is clearly earlier, one e-mail
 * goes out with a link that moves the appointment (the slot is never held for them: first to move gets it).
 */

/** Only offer a time that wins at least this much over the current appointment. */
export const WAITLIST_MIN_GAIN_MINUTES = 60;
/** At most one e-mail every 3 hours per appointment, and never the same time twice. */
export const WAITLIST_RESEND_AFTER_HOURS = 3;
/** After 5 offers the patient has seen enough: the entry closes and the appointment stays as it is. */
export const WAITLIST_MAX_OFFERS = 5;
/** Too close to the appointment (or past the online deadline to move it): nothing useful left to offer. */
export const WAITLIST_MIN_LEAD_HOURS = 3;
/** The engine is asked at most this many days ahead (it computes 31 days at most). */
export const WAITLIST_LOOKAHEAD_DAYS = 30;

export type WaitlistEndReason = 'PATIENT' | 'APPOINTMENT_ENDED' | 'TOO_LATE' | 'MAX_OFFERS';

export interface WaitlistState {
  status: string;
  startsAt: Date;
  /** Last moment the patient can still move the appointment online (motive's cancellation deadline). */
  moveDeadline: Date;
  offerCount: number;
  lastNotifiedAt: Date | null;
}

/** Can the patient join the waiting list for this appointment right now? */
export function canJoinWaitlist(s: Pick<WaitlistState, 'status' | 'startsAt' | 'moveDeadline'>, now: Date): boolean {
  if (s.status !== 'CONFIRMED' && s.status !== 'PENDING_VALIDATION') return false;
  return s.moveDeadline > now && s.startsAt.getTime() - now.getTime() >= WAITLIST_MIN_LEAD_HOURS * 3_600_000;
}

/**
 * Before looking for a time: END (close the entry, with why), WAIT (not now: quiet hours or a recent e-mail),
 * or LOOK (ask the engine for the first free time).
 */
export function waitlistPrecheck(s: WaitlistState, now: Date): { action: 'END'; reason: WaitlistEndReason } | { action: 'WAIT' } | { action: 'LOOK' } {
  if (s.status !== 'CONFIRMED' && s.status !== 'PENDING_VALIDATION') return { action: 'END', reason: 'APPOINTMENT_ENDED' };
  if (!canJoinWaitlist(s, now)) return { action: 'END', reason: 'TOO_LATE' };
  if (s.offerCount >= WAITLIST_MAX_OFFERS) return { action: 'END', reason: 'MAX_OFFERS' };
  if (!isWithinSendWindow(now)) return { action: 'WAIT' };
  if (s.lastNotifiedAt && now.getTime() - s.lastNotifiedAt.getTime() < WAITLIST_RESEND_AFTER_HOURS * 3_600_000) return { action: 'WAIT' };
  return { action: 'LOOK' };
}

/** Is this free time worth an e-mail? Clearly earlier than the appointment, and not the one already offered. */
export function isWorthOffering(slot: Date | null, appointmentStartsAt: Date, lastOfferedSlot: Date | null): slot is Date {
  if (!slot) return false;
  if (appointmentStartsAt.getTime() - slot.getTime() < WAITLIST_MIN_GAIN_MINUTES * 60_000) return false;
  return !lastOfferedSlot || lastOfferedSlot.getTime() !== slot.getTime();
}
