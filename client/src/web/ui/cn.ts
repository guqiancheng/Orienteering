import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** 合并条件类名与 Tailwind 冲突类，保留后者覆盖前者的语义。 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
