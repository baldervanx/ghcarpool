import express from 'express';
import request from 'supertest';
import { guardFirebaseReadOnly } from '../fb-sync/read-only';

const app = express();
app.use('/api/v1', guardFirebaseReadOnly);
app.use((_req, res) => res.status(204).end());

it.each([
  ['post', '/api/v1/bookings'],
  ['delete', '/api/v1/bookings/p/b'],
  ['post', '/api/v1/trips'],
  ['delete', '/api/v1/admin/trips/t'],
  ['post', '/api/v1/admin/users'],
  ['post', '/api/v1/operations/booking/commit'],
  ['post', '/api/v1/operations/booking_edit/commit'],
  ['post', '/api/v1/operations/trip/commit'],
] as const)('blocks %s %s', async (method, url) => {
  expect((await request(app)[method](url)).status).toBe(503);
});

it.each(['/api/v1/bookings', '/api/v1/trips', '/api/v1/admin/users'])('allows reads of %s', async url => {
  expect((await request(app).get(url)).status).toBe(204);
});
