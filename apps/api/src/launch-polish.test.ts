import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { addDaysToDateKey, toDateKey } from '@twabibu/utils';
import { createApp } from './bootstrap.js';
import { loadConfig } from './config.js';
import { PrismaService } from './prisma/prisma.service.js';
import { RedisService } from './redis/redis.service.js';

// Fixes found by the pre-launch audit (30/12/2026).
const AMINA = 'amina.said@demo.twabibu.km';
const address = `polish-${Date.now()}@test.twabibu.km`;

describe('Pre-launch fixes', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const created = { appointments: [] as string[], records: [] as string[] };
  let aminaHadProfile = true;

  async function login(email: string, firstName = 'Polish') {
    await app.get(RedisService).client.del(`twabibu:otp-rate:${email}`);
    const agent = request.agent(app.getHttpServer());
    await agent.post('/v1/auth/otp/request').send({ email }).expect(200);
    const res = await agent.post('/v1/auth/otp/verify').send({ email, code: '000000' }).expect(200);
    if (res.body.status !== 'LOGGED_IN') {
      await agent.post('/v1/auth/signup/patient').send({ signupToken: res.body.signupToken, firstName, lastName: 'Patient', birthDate: '1988-04-04', acceptTerms: true }).expect(201);
    }
    return agent;
  }

  before(async () => {
    app = await createApp(loadConfig({ ...process.env, NODE_ENV: 'test' }));
    await app.init();
    prisma = app.get(PrismaService);
    aminaHadProfile = !!(await prisma.user.findUnique({ where: { email: AMINA }, include: { patientProfile: true } }))?.patientProfile;
  });

  after(async () => {
    if (prisma) {
      await prisma.appointment.deleteMany({ where: { id: { in: created.appointments } } });
      await prisma.patientRecord.deleteMany({ where: { id: { in: created.records } } });
      const user = await prisma.user.findUnique({ where: { email: address }, include: { patientProfile: true } });
      if (user?.patientProfile) {
        await prisma.appointment.deleteMany({ where: { patientProfileId: user.patientProfile.id } });
        await prisma.patientRecord.deleteMany({ where: { patientProfileId: user.patientProfile.id } });
      }
      await prisma.user.deleteMany({ where: { email: address } });
      await prisma.notification.deleteMany({ where: { recipient: address } });
      await prisma.otpCode.deleteMany({ where: { recipient: address } });
      if (!aminaHadProfile) await prisma.patientProfile.deleteMany({ where: { user: { email: AMINA } } });
    }
    await app?.close();
  });

  it('does not leave a new relative behind when the booking is refused', async () => {
    const profile = (await request(app.getHttpServer()).get('/v1/practitioners/amina-said').expect(200)).body;
    const motive = profile.agenda.motives[0];
    const from = addDaysToDateKey(toDateKey(new Date()), 32);
    const avail = (await request(app.getHttpServer()).get(`/v1/practitioners/amina-said/availabilities?motiveId=${motive.id}&from=${from}&to=${addDaysToDateKey(from, 6)}`).expect(200)).body;
    const slot = avail.days.flatMap((d: { slots: { startsAt: string }[] }) => d.slots)[0];
    const patient = await login(address);
    const body = { agendaId: avail.agendaId, motiveId: motive.id, startsAt: slot.startsAt };
    await patient.post('/v1/booking/locks').send(body).expect(201);

    // The practice books the same time at the desk, while the patient is still filling in the funnel.
    const amina = await login(AMINA);
    const orgId = (await amina.get('/v1/pro/me').expect(200)).body.memberships[0].organizationId;
    const desk = (
      await amina
        .post(`/v1/pro/orgs/${orgId}/appointments`)
        .send({ ...body, notifyPatient: false, newPatient: { firstName: 'Guichet', lastName: 'Polish' } })
        .expect(201)
    ).body;
    created.appointments.push(desk.id);
    created.records.push(desk.patient.id);

    const res = await patient
      .post('/v1/booking/appointments')
      .send({ ...body, instructionsAccepted: true, newRelative: { firstName: 'Orphelin', lastName: 'Polish', birthDate: '2021-01-01', relationship: 'ENFANT' } });
    assert.ok(res.status >= 400, `booking should be refused, got ${res.status}`);
    const me = (await patient.get('/v1/me').expect(200)).body;
    assert.equal(me.relatives.length, 0, 'no relative is kept for a refused booking');
  });

  it('gives a Pro account a patient profile on the same account, once', async () => {
    const amina = await login(AMINA);
    if (aminaHadProfile) return;
    await amina.get('/v1/me/appointments').expect(403);
    const me = (await amina.post('/v1/me/patient-profile').send({ firstName: 'Amina', lastName: 'Saïd', birthDate: '1982-06-15' }).expect(201)).body;
    assert.equal(me.profile.firstName, 'Amina');
    await amina.get('/v1/me/appointments').expect(200);
    await amina.post('/v1/me/patient-profile').send({ firstName: 'Amina', lastName: 'Saïd', birthDate: '1982-06-15' }).expect(409);
  });
});
