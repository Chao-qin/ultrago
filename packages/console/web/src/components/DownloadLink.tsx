import type { ReactNode } from 'react';
import { downloadFile } from '../lib/downloads';

export function DownloadLink({ href, name, className, children }: { href?: string; name?: string | null; className?: string; children: ReactNode }) {
  if (!href) return <span className={className}>{children}</span>;
  return <a href={href} download={name ?? ''} className={className} onClick={(event) => {
    event.preventDefault();
    downloadFile(href, name ?? '');
  }}>{children}</a>;
}
