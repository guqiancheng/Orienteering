import { useEffect, useRef } from 'react';
import { BrowserQRCodeSvgWriter } from '@zxing/browser';

/**
 * 用已安装的 @zxing/browser 渲染接管二维码，不新增依赖。
 * 码值与手输的 6 位取回码相同，最终仍由 /takeover/redeem 领用。
 */
export function QrCodeView({
  value,
  label,
  size = 216,
}: {
  value: string;
  label: string;
  size?: number;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    container.replaceChildren();
    try {
      const writer = new BrowserQRCodeSvgWriter();
      const svg = writer.write(value, size, size);
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', label);
      svg.setAttribute('width', String(size));
      svg.setAttribute('height', String(size));
      container.append(svg);
    } catch {
      const fallback = document.createElement('p');
      fallback.className = 'text-sm font-bold text-mobile-danger';
      fallback.textContent = '二维码生成失败，请使用下方 6 位取回码。';
      container.append(fallback);
    }
    return () => {
      container.replaceChildren();
    };
  }, [label, size, value]);

  return <div ref={containerRef} className="mx-auto w-fit rounded-lg bg-white p-3" />;
}
