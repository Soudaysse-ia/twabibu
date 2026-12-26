import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { addDaysToDateKey, toDateKey, zonedToUtc } from '@twabibu/utils';
import { createApp } from './bootstrap.js';
import { loadConfig } from './config.js';
import { isWithinSendWindow } from './notifications/reminder-rules.js';
import { PrismaService } from './prisma/prisma.service.js';
import { WaitlistService } from './waitlist/waitlist.service.js';

const email = () => `attente-${Date.now()}-${Math.floor(Math.random() * 1e6)}@test.twabibu.km`;

async function signUp(agent: request.Agent, address: string) {
  await agent.post('/v1/auth/otp/request').send({ email: address }).expect(200);
  const verify = await agent.post('/v1/auth/otp/verify').send({ email: address, code: '000000' }).expect(200);
  await agent.post('/v1/auth/signup/patient').send({ signupToken: verify.body.signupToken, firstName: 'Attente', lastName: 'Patient', birthDate: '1985-03-02', acceptTerms: true }).expect(201);
}

describe('Waiting list (BOOK-10, AGENDA-11)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let waitlist: WaitlistService;
  const emails: string[] = [];

  before(async () => {
    app = await createApp(loadConfig({ ...process.env, NODE_ENV: 'test' }));
    await app.init();
    prisma = app.get(PrismaService);
    waitlist = app.get(WaitlistService);
  });

  after(async () => {
    if (prisma) {
      const users = await prisma.user.findMany({ where: { email: { in: emails } }, include: { patientProfile: true } });
      const profileIds = users.map((u) => u.patientProfile?.id).filter((id): id is string => !!id);
      await prisma.appointment.deleteMany({ where: { patientProfileId: { in: profileIds } } });
      await prisma.patientRecord.deleteMany({ where: { patientProfileId: { in: profileIds } } });
      await prisma.user.deleteMany({ where: { id: { in: users.map((u) => u.id) } } });
      await prisma.notification.deleteMany({ where: { recipient: { in: emails } } });
      await prisma.otpCode.deleteMany({ where: { recipient: { in: emails } } });
    }
    await app?.close();
  });

  it('offers an earlier time once, by e-mail, and stops when asked or when the appointment ends', async () => {
    const profile = (await request(app.getHttpServer()).get('/v1/practitioners/amina-said').expect(200)).body;
    const motive = profile.agenda.motives[0];
    const from = addDaysToDateKey(toDateKey(new Date()), 18);
    const avail = (await request(app.getHttpServer()).get(`/v1/practitioners/amina-said/availabilities?motiveId=${motive.id}&from=${from}&to=${addDaysToDateKey(from, 6)}`).expect(200)).body;
    const slots: { startsAt: string }[] = avail.days.flatMap((d: { slots: { startsAt: string }[] }) => d.slots);
    assert.ok(slots.length, 'demo agenda should have slots in three weeks');
    const late = slots[slots.length - 1]!.startsAt;

    const patient = request.agent(app.getHttpServer());
    const address = email();
    emails.push(address);
    await signUp(patient, address);
    const body = { agendaId: avail.agendaId, motiveId: motive.id, startsAt: late };
    await patient.post('/v1/booking/locks').send(body).expect(201);
    const booked = (await patient.post('/v1/booking/appointments').send({ ...body, instructionsAccepted: true }).expect(201)).body;
    assert.deepEqual(booked.waitlist, { active: false, available: true });

    // Somebody else cannot put this appointment on the waiting list.
    const other = request.agent(app.getHttpServer());
    const otherAddress = email();
    emails.push(otherAddress);
    await signUp(other, otherAddress);
    await other.put(`/v1/me/appointments/${booked.id}/waitlist`).expect(404);

    assert.deepEqual((await patient.put(`/v1/me/appointments/${booked.id}/waitlist`).expect(200)).body, { active: true });
    const listed = (await patient.get('/v1/me/appointments?scope=upcoming').expect(200)).body.find((a: { id: string }) => a.id === booked.id);
    assert.equal(listed.waitlist.active, true);

    // Run at a daytime moment: today if it is daytime in Moroni, otherwise tomorrow at 10:00.
    let now = new Date();
    if (!isWithinSendWindow(now)) now = zonedToUtc(addDaysToDateKey(toDateKey(now), 1), 10 * 60);
    const first = await waitlist.run(now);
    assert.ok(first.offered >= 1);
    const offers = await prisma.notification.findMany({ where: { relatedAppointmentId: booked.id, template: 'appointment.waitlist_offer' } });
    assert.equal(offers.length, 1);
    const payload = offers[0]!.payload as { text: string; subject: string };
    assert.match(payload.subject, /Un créneau plus tôt est libre/);
    assert.match(payload.text, new RegExp(`/mon-compte/rendez-vous/${booked.id}/deplacer\\?creneau=`));
    assert.doesNotMatch(payload.text, new RegExp(motive.name), 'no motive in the e-mail');

    // Not twice within 3 hours, even if the scheduler runs again.
    await waitlist.run(new Date(now.getTime() + 15 * 60_000));
    assert.equal(await prisma.notification.count({ where: { relatedAppointmentId: booked.id, template: 'appointment.waitlist_offer' } }), 1);

    // The patient stops it.
    assert.deepEqual((await patient.delete(`/v1/me/appointments/${booked.id}/waitlist`).expect(200)).body, { active: false });
    const entry = await prisma.waitlistEntry.findUniqueOrThrow({ where: { appointmentId: booked.id } });
    assert.equal(entry.endReason, 'PATIENT');

    // Joined again, then the appointment is cancelled: the next run closes the entry without writing.
    await patient.put(`/v1/me/appointments/${booked.id}/waitlist`).expect(200);
    await patient.post(`/v1/me/appointments/${booked.id}/cancel`).expect(200);
    await waitlist.run(new Date(now.getTime() + 4 * 3_600_000));
    const closed = await prisma.waitlistEntry.findUniqueOrThrow({ where: { appointmentId: booked.id } });
    assert.equal(closed.endReason, 'APPOINTMENT_ENDED');
    assert.equal(await prisma.notification.count({ where: { relatedAppointmentId: booked.id, template: 'appointment.waitlist_offer' } }), 1);
    await patient.put(`/v1/me/appointments/${booked.id}/waitlist`).expect(409);
  });
});
