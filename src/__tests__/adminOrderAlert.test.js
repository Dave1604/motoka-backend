import { jest, it, expect } from '@jest/globals';
const sent = [];
jest.unstable_mockModule('../services/email/email.service.js', () => ({ sendEmail: jest.fn(async (m) => { sent.push(m); return {}; }), default: {} }));
jest.unstable_mockModule('../config/supabase.js', () => ({ getSupabaseAdmin: () => ({ from() { return this; }, select() { return this; }, eq() { return this; }, async maybeSingle() { return { data: { delivery_address: '1 Test Street', delivery_lga: 'Ikeja', delivery_state: 'LA', delivery_contact: '08012345678' } }; } }) }));
process.env.ADMIN_ORDER_ALERT_EMAILS = 'ops@example.test';
const m = await import('../services/email/adminOrderAlert.service.js');
it('both order emails carry the delivery details', async () => {
  await m.sendAdminOrderAlert({ orderNumber: 'ORD-1', customerName: 'T', amountNaira: 1, reference: 'r' });
  const guest = Object.entries(m).find(([k]) => /guest/i.test(k))[1];
  await guest({ plateNumber: 'ABC', totalAmountKobo: 100, delivery: { address: '2 Guest Road', lga: 'Ikeja', state: 'LA', contact: '08099999999' } });
  expect(sent).toHaveLength(2);
  expect(sent[0].html).toContain('1 Test Street, Ikeja, LA'); expect(sent[0].html).toContain('08012345678');
  expect(sent[1].html).toContain('2 Guest Road, Ikeja, LA'); expect(sent[1].html).toContain('08099999999');
});
