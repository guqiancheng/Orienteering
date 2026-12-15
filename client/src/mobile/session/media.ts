import { apiClient } from '../../shared/api';

/**
 * 读取带会话凭证的照片等二进制媒体：绝对地址直接使用原生 fetch 携带凭证，
 * 站内路径统一走 apiClient.fetchBinary。
 */
export async function fetchPhotoBlob(url: string, token: string): Promise<Blob> {
  if (/^https?:\/\//i.test(url)) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      throw new Error(`无法读取照片，请稍后重试。请求详情：HTTP ${response.status}`);
    }
    return response.blob();
  }
  return apiClient.fetchBinary(url, { token });
}
