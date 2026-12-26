import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { addDaysToDateKey, toDateKey } from '@twabibu/utils';
import { createApp } from './bootstrap.js';
import { loadConfig } from './config.js';
import { PrismaService } from './prisma/prisma.service.js';

const address = `suppression-${Date.now()}@test.twabibu.km`;

describe('Account deletion (ACCOUNT-05)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const userIds: string[] = [];

  before(async () => {
    app = await createApp(loadConfig({ ...process.env, NODE_ENV: 'test' }));
    await app.init();
    prisma = app.get(PrismaService);
  });

  after(async () => {
    if (prisma) {
      const profiles = await prisma.patientProfile.findMany({ where: { userId: { in: userIds } }, select: { id: true } });
      const profileIds = profiles.map((p) => p.id);
      await prisma.appointment.deleteMany({ where: { patientProfileId: { in: profileIds } } });
      await prisma.patientRecord.deleteMany({ where: { patientProfileId: { in: profileIds } } });
      // The audit log is append-only: the erased account row stays, with nothing left to identify anyone.
      await prisma.user.deleteMany({ where: { id: { in: userIds }, status: { not: 'DELETED' } } });
      await prisma.notification.deleteMany({ where: { recipient: address } });
      await prisma.otpCode.deleteMany({ where: { recipient: address } });
    }
    await app?.close();
  });

  async function signIn(agent: request.Agent) {
    await agent.post('/v1/auth/otp/request').send({ email: address }).expect(200);
    return (await agent.post('/v1/auth/otp/verify').send({ email: address, code: '000000' }).expect(200)).body as { status: string; signupToken?: string };
  }

  it('asks to cancel what is still to come, then erases the identity and closes every session', async () => {
    const patient = request.agent(app.getHttpServer());
    const first = await signIn(patient);
    await patient.post('/v1/auth/signup/patient').send({ signupToken: first.signupToken, firstName: 'Sitti', lastName: 'Effacée', birthDate: '1992-07-01', acceptTerms: true }).expect(201);
    const me = (await patient.get('/v1/me').expect(200)).body;
    userIds.push(me.id);
    await patient.post('/v1/me/relatives').send({ firstName: 'Nassim', lastName: 'Effacé', birthDate: '2019-02-02', relationship: 'ENFANT' }).expect(201);

    const profile = (await request(app.getHttpServer()).get('/v1/practitioners/amina-said').expect(200)).body;
    const motive = profile.agenda.motives[0];
    const from = addDaysToDateKey(toDateKey(new Date()), 26);
    const avail = (await request(app.getHttpServer()).get(`/v1/practitioners/amina-said/availabilities?motiveId=${motive.id}&from=${from}&to=${addDaysToDateKey(from, 6)}`).expect(200)).body;
    const slot = avail.days.flatMap((d: { slots: { startsAt: string }[] }) => d.slots)[0];
    const body = { agendaId: avail.agendaId, motiveId: motive.id, startsAt: slot.startsAt };
    await patient.post('/v1/booking/locks').send(body).expect(201);
    const booked = (await patient.post('/v1/booking/appointments').send({ ...body, instructionsAccepted: true }).expect(201)).body;

    const refused = await patient.post('/v1/me/delete-account').expect(409);
    assert.equal(refused.body.details.reason, 'UPCOMING_APPOINTMENTS');

    await patient.post(`/v1/me/appointments/${booked.id}/cancel`).expect(200);
    assert.deepEqual((await patient.post('/v1/me/delete-account').expect(200)).body, { deleted: true });

    await patient.get('/v1/me').expect(401);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: me.id }, include: { patientProfile: { include: { relatives: true } } } });
    assert.equal(user.status, 'DELETED');
    assert.equal(user.email, null);
    assert.equal(user.patientProfile?.lastName, 'supprimé');
    assert.equal(user.patientProfile?.relatives.length, 0);

    // The same address can start afresh: a new, empty account.
    const again = await signIn(request.agent(app.getHttpServer()));
    assert.equal(again.status, 'SIGNUP_REQUIRED');
  });
});
