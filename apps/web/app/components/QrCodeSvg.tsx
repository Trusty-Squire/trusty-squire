"use client";

import { useMemo } from "react";
import { encodeQrCode } from "./qr-encoder";

interface QrCodeSvgProps {
  value: string;
  size?: number;
  label: string;
  className?: string;
}

export function QrCodeSvg({ value, size = 132, label, className }: QrCodeSvgProps) {
  const rendered = useMemo(() => {
    try {
      const qr = encodeQrCode(value);
      const quiet = 2;
      const total = qr.size + quiet * 2;
      const parts: string[] = [];
      for (let r = 0; r < qr.size; r++) {
        for (let c = 0; c < qr.size; c++) {
          if (qr.modules[r]![c]) {
            parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
          }
        }
      }
      return { total, path: parts.join("") };
    } catch {
      return null;
    }
  }, [value]);

  if (rendered === null) return null;

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${rendered.total} ${rendered.total}`}
      width={size}
      height={size}
      className={className}
      shapeRendering="crispEdges"
    >
      <rect width={rendered.total} height={rendered.total} fill="#FFFFFF" />
      <path d={rendered.path} fill="#141518" />
    </svg>
  );
}
