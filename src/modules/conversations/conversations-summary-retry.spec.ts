import { ForbiddenException } from '@nestjs/common';
import { ConversationsController } from './conversations.controller';

const ents = (maxDocs: number) => ({
  getUserEntitlements: jest.fn().mockResolvedValue({ entitlements: { maxDocumentsPerMonth: maxDocs, allowedDocumentDepths: maxDocs > 0 ? ['brief'] : [] } }),
});
const usage = (used: number, limit: number) => ({ getStatus: jest.fn().mockResolvedValue({ used, limit, remaining: Math.max(0, limit - used), canUse: used < limit }) });
const conversations = (status: string) => ({
  assertOwnership: jest.fn().mockResolvedValue(undefined),
  getConversation: jest.fn().mockResolvedValue({ summary_status: status }),
  requestSummary: jest.fn().mockResolvedValue(true),
});
const make = (cs: any, e: any, u: any) => new ConversationsController(cs, {} as any, {} as any, {} as any, {} as any, e, u);

describe('POST /conversations/:id/summary/retry', () => {
  it('records a request the gateway sweep picks up on its next pass', async () => {
    const cs = conversations('failed');
    const res = await make(cs, ents(5), usage(1, 5)).retrySummary('u1', 'c1');
    expect(res).toEqual({ status: 'requested' });
    const [, , opts] = cs.requestSummary.mock.calls[0];
    expect(Date.now() - opts.requestedAt.getTime()).toBeGreaterThan(2 * 60_000);
  });

  it('leaves a summary that is already generating alone', async () => {
    const cs = conversations('pending');
    await expect(make(cs, ents(5), usage(1, 5)).retrySummary('u1', 'c1')).resolves.toEqual({ status: 'pending' });
    expect(cs.requestSummary).not.toHaveBeenCalled();
  });

  it('refuses when the document allowance is used up or not in the plan', async () => {
    for (const [e, u] of [[ents(5), usage(5, 5)], [ents(0), usage(0, 0)]]) {
      const cs = conversations('failed');
      await expect(make(cs, e, u).retrySummary('u1', 'c1')).rejects.toBeInstanceOf(ForbiddenException);
      expect(cs.requestSummary).not.toHaveBeenCalled();
    }
  });
});
