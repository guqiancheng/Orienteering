import { ChecksumException, FormatException, NotFoundException } from '@zxing/library';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(),
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  decodeFromConstraints: vi.fn(),
  controls: { stop: vi.fn() },
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: mocks.isNativePlatform },
  registerPlugin: () => ({
    checkPermissions: mocks.checkPermissions,
    requestPermissions: mocks.requestPermissions,
  }),
}));

vi.mock('@zxing/browser', () => ({
  BrowserQRCodeReader: class {
    decodeFromConstraints = mocks.decodeFromConstraints;
  },
}));

import { ensureQrCameraPermission, startQrVideoScan } from './scanner';

const video = {} as HTMLVideoElement;
const onDecoded = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isNativePlatform.mockReturnValue(true);
  mocks.checkPermissions.mockResolvedValue({ camera: 'granted' });
  mocks.requestPermissions.mockResolvedValue({ camera: 'granted' });
  mocks.decodeFromConstraints.mockResolvedValue(mocks.controls);
});

describe('QR camera permission and scan lifecycle', () => {
  it('requests native camera permission before starting ZXing on first use', async () => {
    mocks.checkPermissions.mockResolvedValue({ camera: 'prompt' });

    const handle = await startQrVideoScan(video, onDecoded);

    expect(mocks.requestPermissions).toHaveBeenCalledTimes(1);
    expect(mocks.decodeFromConstraints).toHaveBeenCalledWith(
      { video: { facingMode: { ideal: 'environment' } }, audio: false },
      video,
      expect.any(Function),
    );
    expect(mocks.checkPermissions.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.decodeFromConstraints.mock.invocationCallOrder[0],
    );

    handle.stop();
    handle.stop();
    expect(mocks.controls.stop).toHaveBeenCalledTimes(1);
  });

  it('reuses an existing native grant without a second system prompt', async () => {
    await startQrVideoScan(video, onDecoded);

    expect(mocks.requestPermissions).not.toHaveBeenCalled();
    expect(mocks.decodeFromConstraints).toHaveBeenCalledTimes(1);
  });

  it('does not start preview after denial and allows a close-and-reopen retry', async () => {
    mocks.checkPermissions
      .mockResolvedValueOnce({ camera: 'prompt' })
      .mockResolvedValueOnce({ camera: 'denied' });
    mocks.requestPermissions
      .mockResolvedValueOnce({ camera: 'denied' })
      .mockResolvedValueOnce({ camera: 'granted' });

    await expect(startQrVideoScan(video, onDecoded)).rejects.toThrow(
      'QR_CAMERA_PERMISSION_DENIED',
    );
    expect(mocks.decodeFromConstraints).not.toHaveBeenCalled();

    await startQrVideoScan(video, onDecoded);
    expect(mocks.requestPermissions).toHaveBeenCalledTimes(2);
    expect(mocks.decodeFromConstraints).toHaveBeenCalledTimes(1);
  });

  it('shares one in-flight native prompt across concurrent scan starts', async () => {
    mocks.checkPermissions.mockResolvedValue({ camera: 'prompt' });
    let resolveRequest!: (value: { camera: 'granted' }) => void;
    mocks.requestPermissions.mockImplementation(
      () =>
        new Promise<{ camera: 'granted' }>((resolve) => {
          resolveRequest = resolve;
        }),
    );

    const first = ensureQrCameraPermission();
    const second = ensureQrCameraPermission();
    await vi.waitFor(() => expect(mocks.requestPermissions).toHaveBeenCalledTimes(1));
    resolveRequest({ camera: 'granted' });

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(mocks.checkPermissions).toHaveBeenCalledTimes(1);
  });

  it('keeps the browser media permission flow outside native platforms', async () => {
    mocks.isNativePlatform.mockReturnValue(false);

    await startQrVideoScan(video, onDecoded);

    expect(mocks.checkPermissions).not.toHaveBeenCalled();
    expect(mocks.requestPermissions).not.toHaveBeenCalled();
    expect(mocks.decodeFromConstraints).toHaveBeenCalledTimes(1);
  });

  it('continues scanning after ordinary per-frame decode misses', async () => {
    let frameCallback:
      | ((result: null, error: unknown) => void)
      | undefined;
    mocks.decodeFromConstraints.mockImplementation(async (_constraints, _element, callback) => {
      frameCallback = callback;
      return mocks.controls;
    });
    const onError = vi.fn();

    await startQrVideoScan(video, onDecoded, onError);
    frameCallback?.(null, NotFoundException.getNotFoundInstance());
    frameCallback?.(null, ChecksumException.getChecksumInstance());
    frameCallback?.(null, FormatException.getFormatInstance());
    frameCallback?.(null, { name: 'NotFoundException' });

    expect(onError).not.toHaveBeenCalled();
    expect(onDecoded).not.toHaveBeenCalled();
  });

  it('reports a terminal frame error once after startup succeeds', async () => {
    let frameCallback:
      | ((result: null, error: unknown) => void)
      | undefined;
    mocks.decodeFromConstraints.mockImplementation(async (_constraints, _element, callback) => {
      frameCallback = callback;
      return mocks.controls;
    });
    const onError = vi.fn();
    const failure = new DOMException('注入的帧读取失败', 'InvalidStateError');

    const handle = await startQrVideoScan(video, onDecoded, onError);
    frameCallback?.(null, failure);
    frameCallback?.(null, failure);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure);
    expect(onDecoded).not.toHaveBeenCalled();
    expect(mocks.controls.stop).not.toHaveBeenCalled();

    handle.stop();
    expect(mocks.controls.stop).not.toHaveBeenCalled();
  });

  it('reports camera stream startup failures through both error channels', async () => {
    const failure = new Error('CAMERA_START_FAILED');
    mocks.decodeFromConstraints.mockRejectedValue(failure);
    const onError = vi.fn();

    await expect(startQrVideoScan(video, onDecoded, onError)).rejects.toBe(failure);
    expect(onError).toHaveBeenCalledWith(failure);
  });
});
