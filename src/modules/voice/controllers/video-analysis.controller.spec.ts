import { ForbiddenException, BadRequestException } from '@nestjs/common';
import { VideoAnalysisController } from './video-analysis.controller';
import { extractedAudioSeconds } from '../services/video-analysis.service';

const file = { buffer: Buffer.alloc(10), mimetype: 'video/mp4', originalname: 'a.mp4', size: 10 } as any;
const ent = (over: Record<string, unknown> = {}) => ({
  getUserEntitlements: jest.fn().mockResolvedValue({ tier: 'plus', entitlements: { maxVideoAnalysesPerMonth: 5, maxVideoMinutesPerAnalysis: 10, ...over } }),
});

describe('VideoAnalysisController quota', () => {
  it('reserves before analysing and keeps the reservation on success', async () => {
    const usage = { tryConsume: jest.fn().mockResolvedValue({ canUse: true, limit: 5 }), release: jest.fn() };
    const svc = { analyseVideo: jest.fn().mockResolvedValue({ transcript: 't' }) };
    const ctrl = new VideoAnalysisController(svc as any, ent() as any, usage as any);
    await expect(ctrl.analyseVideo('u1', file)).resolves.toEqual({ data: { transcript: 't' } });
    expect(usage.tryConsume.mock.invocationCallOrder[0]).toBeLessThan(svc.analyseVideo.mock.invocationCallOrder[0]);
    expect(svc.analyseVideo).toHaveBeenCalledWith(file, { maxDurationSeconds: 600 });
    expect(usage.release).not.toHaveBeenCalled();
  });

  it('refuses without doing the work when the reservation fails', async () => {
    const usage = { tryConsume: jest.fn().mockResolvedValue({ canUse: false, limit: 5 }), release: jest.fn() };
    const svc = { analyseVideo: jest.fn() };
    const ctrl = new VideoAnalysisController(svc as any, ent() as any, usage as any);
    await expect(ctrl.analyseVideo('u1', file)).rejects.toBeInstanceOf(ForbiddenException);
    expect(svc.analyseVideo).not.toHaveBeenCalled();
  });

  it('gives the reservation back when the analysis fails', async () => {
    const usage = { tryConsume: jest.fn().mockResolvedValue({ canUse: true, limit: 5 }), release: jest.fn().mockResolvedValue(undefined) };
    const svc = { analyseVideo: jest.fn().mockRejectedValue(new BadRequestException('too long')) };
    const ctrl = new VideoAnalysisController(svc as any, ent() as any, usage as any);
    await expect(ctrl.analyseVideo('u1', file)).rejects.toBeInstanceOf(BadRequestException);
    expect(usage.release).toHaveBeenCalledWith('u1', 'video_analyses', 1);
  });

  it('computes extracted audio length from the 16 kHz mono WAV size', () => {
    expect(extractedAudioSeconds(Buffer.alloc(44 + 32_000 * 90))).toBe(90);
  });
});
