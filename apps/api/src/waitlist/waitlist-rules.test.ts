import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canJoinWaitlist, isWorthOffering, WAITLIST_MAX_OFFERS, waitlistPrecheck, type WaitlistState } from './waitlist-rules.js';

// 10:00 in Moroni (UTC+3) = 07:00 UTC.
const now = new Date('2027-01-11T07:00:00Z');
const inDays = (d: number, hour = 9) => new Date(Date.UTC(2027, 0, 11 + d, hour - 3));
const base: WaitlistState = { status: 'CONFIRMED', startsAt: inDays(10), moveDeadline: inDays(9), offerCount: 0, lastNotifiedAt: null };

test('join: only an upcoming, still movable appointment', () => {
  assert.equal(canJoinWaitlist(base, now), true);
  assert.equal(canJoinWaitlist({ ...base, status: 'PENDING_VALIDATION' }, now), true);
  assert.equal(canJoinWaitlist({ ...base, status: 'CANCELLED_BY_PATIENT' }, now), false);
  assert.equal(canJoinWaitlist({ ...base, moveDeadline: new Date(now.getTime() - 1) }, now), false);
  assert.equal(canJoinWaitlist({ ...base, startsAt: new Date(now.getTime() + 2 * 3_600_000), moveDeadline: inDays(1) }, now), false);
});

test('precheck: closes the entry when the appointment ended, is too close, or after the last offer', () => {
  assert.deepEqual(waitlistPrecheck({ ...base, status: 'CANCELLED_BY_PRACTICE' }, now), { action: 'END', reason: 'APPOINTMENT_ENDED' });
  assert.deepEqual(waitlistPrecheck({ ...base, moveDeadline: new Date(now.getTime() - 1) }, now), { action: 'END', reason: 'TOO_LATE' });
  assert.deepEqual(waitlistPrecheck({ ...base, offerCount: WAITLIST_MAX_OFFERS }, now), { action: 'END', reason: 'MAX_OFFERS' });
});

test('precheck: never at night, never twice within 3 hours', () => {
  assert.deepEqual(waitlistPrecheck(base, now), { action: 'LOOK' });
  // 22:00 in Moroni.
  assert.deepEqual(waitlistPrecheck(base, new Date('2027-01-11T19:00:00Z')), { action: 'WAIT' });
  assert.deepEqual(waitlistPrecheck({ ...base, lastNotifiedAt: new Date(now.getTime() - 2 * 3_600_000) }, now), { action: 'WAIT' });
  assert.deepEqual(waitlistPrecheck({ ...base, lastNotifiedAt: new Date(now.getTime() - 3 * 3_600_000) }, now), { action: 'LOOK' });
});

test('offer: clearly earlier and not the same time again', () => {
  const appt = inDays(10);
  assert.equal(isWorthOffering(null, appt, null), false);
  assert.equal(isWorthOffering(inDays(2), appt, null), true);
  assert.equal(isWorthOffering(new Date(appt.getTime() - 30 * 60_000), appt, null), false);
  assert.equal(isWorthOffering(inDays(2), appt, inDays(2)), false);
  assert.equal(isWorthOffering(inDays(3), appt, inDays(2)), true);
});
