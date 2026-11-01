/**
 * Katalogversioner (CatalogVersion) som bumpas av databas-triggers.
 * Klienter jämför versionerna i GET /bookings för att veta när cachen är inaktuell.
 */

import request from 'supertest';
import app from '../app';
import prisma from '../db/prisma';
import { createTestUser, createTestCar, loginAgent } from './helpers';
import { assertBookingTestDatabase } from './booking-test-database';

async function versionOf(key: string): Promise<number> {
  const row = await prisma.catalogVersion.findUniqueOrThrow({ where: { key } });
  return row.version;
}

let userId: string;
let carId: string;
let destinationId: string;
let userAgent: request.Agent;

beforeAll(async () => {
  await assertBookingTestDatabase();
  const { user, password } = await createTestUser();
  userId = user.id;
  userAgent = await loginAgent(user.email, password);
  carId = (await createTestCar()).id;
  destinationId = (await prisma.destination.create({
    data: { name: 'Katalog-test', shortName: 'KT', distance: 10 },
  })).id;
});

afterAll(async () => {
  await prisma.destination.deleteMany({ where: { id: destinationId } });
  await prisma.car.deleteMany({ where: { id: carId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

describe('CatalogVersion triggers', () => {
  it('bumpar destinations vid namnändring', async () => {
    const before = await versionOf('destinations');
    await prisma.destination.update({ where: { id: destinationId }, data: { name: 'Katalog-test 2' } });
    expect(await versionOf('destinations')).toBe(before + 1);
  });

  it('bumpar inte destinations vid ändring av ett icke-katalogfält', async () => {
    const before = await versionOf('destinations');
    await prisma.destination.update({ where: { id: destinationId }, data: { version: { increment: 1 } } });
    expect(await versionOf('destinations')).toBe(before);
  });

  it('bumpar cars vid ändring av katalogfält men inte vid version-ökning', async () => {
    const before = await versionOf('cars');
    await prisma.car.update({ where: { id: carId }, data: { version: { increment: 1 } } });
    expect(await versionOf('cars')).toBe(before);

    await prisma.car.update({ where: { id: carId }, data: { range: 321 } });
    expect(await versionOf('cars')).toBe(before + 1);
  });

  it('bumpar users vid namnändring men inte vid lösenordsbyte', async () => {
    const before = await versionOf('users');
    await prisma.user.update({ where: { id: userId }, data: { passwordHash: 'x-hash' } });
    expect(await versionOf('users')).toBe(before);

    await prisma.user.update({ where: { id: userId }, data: { shortName: 'JT' } });
    expect(await versionOf('users')).toBe(before + 1);
  });

  it('bumpar destinations vid insert och delete', async () => {
    const before = await versionOf('destinations');
    const created = await prisma.destination.create({ data: { name: 'Temp-katalog', distance: 5 } });
    await prisma.destination.delete({ where: { id: created.id } });
    expect(await versionOf('destinations')).toBe(before + 2);
  });
});

describe('GET /api/v1/bookings catalogVersions', () => {
  it('returnerar katalogversioner i svaret', async () => {
    const res = await userAgent.get('/api/v1/bookings').query({ startDate: '2099-01-01', endDate: '2099-01-02' });
    expect(res.status).toBe(200);
    expect(res.body.catalogVersions).toEqual({
      users: await versionOf('users'),
      cars: await versionOf('cars'),
      destinations: await versionOf('destinations'),
      settings: await versionOf('settings'),
    });
  });

  it('skickar med destinationName så klienten kan visa namnet utan katalog-cache', async () => {
    const dcb = await prisma.dateCarBooking.create({
      data: { date: '2099-01-01', carId, bookings: { create: {
        startTime: 600, endTime: 700, distance: 10, destinationId, byUserId: userId,
        users: { create: { userId } },
      } } },
    });
    try {
      const res = await userAgent.get('/api/v1/bookings').query({ startDate: '2099-01-01', endDate: '2099-01-02' });
      const entry = res.body.bookings.find((b: { id: string }) => b.id === dcb.id);
      expect(entry.bookings[0].destination).toBe(destinationId);
      expect(entry.bookings[0].destinationName).toBe('Katalog-test 2');
    } finally {
      await prisma.dateCarBooking.delete({ where: { id: dcb.id } });
    }
  });
});
