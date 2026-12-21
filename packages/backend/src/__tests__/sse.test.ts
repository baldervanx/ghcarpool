import { response, type Response } from 'express';
import { sendEvent, subscribe, unsubscribe } from '../lib/sse';

it('sends a trace ID and clears it on events without a trace', () => {
  const res: Response = Object.create(response);
  res.setHeader = jest.fn().mockReturnThis();
  res.flushHeaders = jest.fn();
  res.write = jest.fn();
  const client = subscribe('bookings:test', res);
  try {
    sendEvent('bookings:test', 'update', { id: 'one' }, 'fbsync-123');
    sendEvent('bookings:test', 'update', { id: 'two' });
    expect(res.write).toHaveBeenNthCalledWith(1, 'id: fbsync-123\nevent: update\ndata: {"id":"one"}\n\n');
    expect(res.write).toHaveBeenNthCalledWith(2, 'id: \nevent: update\ndata: {"id":"two"}\n\n');
  } finally {
    unsubscribe(client);
  }
});
