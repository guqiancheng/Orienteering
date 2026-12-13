import { App } from '@capacitor/app';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Preferences } from '@capacitor/preferences';
import {
  captureCheckpointPhoto,
  persistCheckpointPhoto,
  type CapturedCheckpointPhoto,
} from './camera';

const PENDING_CAPTURE_KEY = 'orienteering.gate0.pending_capture';

type ReportCameraProbe = (
  message: string,
  kind: 'ok' | 'warn' | 'err',
  result?: {
    source: 'getPhoto' | 'appRestoredResult';
    photo: CapturedCheckpointPhoto;
    sizeBytes: number;
  },
) => void | Promise<void>;

export async function installCameraProbe(
  button: HTMLButtonElement,
  report: ReportCameraProbe,
): Promise<void> {
  let restoring = false;

  async function reportSaved(
    photo: CapturedCheckpointPhoto,
    source: 'getPhoto' | 'appRestoredResult',
  ): Promise<void> {
    const file = await Filesystem.stat({ path: photo.photoFile, directory: Directory.Data });
    if (file.type !== 'file' || file.size <= 0) {
      throw new Error('保存的照片为空');
    }
    await Preferences.remove({ key: PENDING_CAPTURE_KEY });
    await report(source === 'getPhoto' ? '拍照并落盘成功' : '恢复并落盘成功', 'ok', {
      source,
      photo,
      sizeBytes: file.size,
    });
  }

  try {
    await App.addListener('appRestoredResult', async (event) => {
      if (event.pluginId !== 'Camera' || event.methodName !== 'getPhoto' || restoring) return;
      restoring = true;
      button.disabled = true;
      try {
        const { value: attemptId } = await Preferences.get({ key: PENDING_CAPTURE_KEY });
        if (!attemptId) return;
        if (!event.success) {
          await Preferences.remove({ key: PENDING_CAPTURE_KEY });
          throw new Error(event.error?.message || '相机已取消');
        }
        const { path, webPath, format } = event.data ?? {};
        if (typeof path !== 'string' || !path) {
          throw new Error('恢复事件缺少相机文件路径');
        }
        await report('正在保存恢复的照片', 'warn');
        const photo = await persistCheckpointPhoto({
          path,
          webPath: typeof webPath === 'string' ? webPath : undefined,
          format: typeof format === 'string' ? format : 'jpeg',
        }, attemptId);
        await reportSaved(photo, 'appRestoredResult');
      } catch (error) {
        await report(`恢复失败：${error instanceof Error ? error.message : error}`, 'err');
      } finally {
        restoring = false;
        button.disabled = false;
      }
    });
  } catch (error) {
    await report(`无法注册相机恢复监听：${error instanceof Error ? error.message : error}`, 'err');
    return;
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const attemptId = `spike_${crypto.randomUUID()}`;
      await Preferences.set({ key: PENDING_CAPTURE_KEY, value: attemptId });
      await report('等待外置相机返回', 'warn');
      let photo: CapturedCheckpointPhoto;
      try {
        photo = await captureCheckpointPhoto(attemptId);
      } catch (error) {
        await Preferences.remove({ key: PENDING_CAPTURE_KEY });
        throw error;
      }
      await reportSaved(photo, 'getPhoto');
    } catch (error) {
      await report(`拍照失败或已取消：${error instanceof Error ? error.message : error}`, 'err');
    } finally {
      button.disabled = false;
    }
  });

  // Capacitor may deliver a saved result as soon as the listener is registered.
  if (!restoring && button.disabled) {
    await report('等待拍照', 'warn');
    button.disabled = false;
  }
}
