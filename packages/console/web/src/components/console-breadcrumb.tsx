import { Link } from 'react-router-dom';
import type { Crumb } from '../lib/navigation';

/**
 * The one breadcrumb.
 *
 * It used to be four spans assembled inline in App.tsx: no links, a hardcoded
 * group for unknown routes, and「详情」appended to `/flow-runs/:id` even though
 * its parent item was 流程编排 — three different pages looked identical from
 * the top bar. Every crumb that has a page behind it is now a real link, so the
 * trail doubles as the way back up.
 */
export function ConsoleBreadcrumb({ crumbs }: { crumbs: Crumb[] }): JSX.Element {
  return (
    <nav className="console-breadcrumb" aria-label="当前位置">
      {crumbs.map((crumb, index) => {
        const current = index === crumbs.length - 1;
        return (
          <span className="console-breadcrumb-node" key={`${crumb.label}-${index}`}>
            {index > 0 && <span className="console-breadcrumb-sep" aria-hidden="true">/</span>}
            {current ? (
              <span className="console-breadcrumb-current" aria-current="page">{crumb.label}</span>
            ) : crumb.to ? (
              <Link className="console-breadcrumb-link" to={crumb.to}>{crumb.label}</Link>
            ) : (
              <span>{crumb.label}</span>
            )}
          </span>
        );
      })}
    </nav>
  );
}