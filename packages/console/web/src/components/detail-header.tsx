import type { JSX, ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button, Space } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';

/**
 * The one detail-page header — 运行详情 / Book 详情 / 流程运行详情.
 *
 * Three of these pages had grown three different tops: a bare back `<Button>`
 * above a gradient card, a link labelled with the *flow name*, and a wrapping
 * two-row bar with the status badge pinned to the far right. The back link was
 * the visible symptom: `/flow-runs/:id`'s said「← 商品预处理与发布」and pointed
 * at the flow editor, so leaving a run landed you back in the editor you came
 * from, never on the run list. Worse, two pages used `nav(-1)`, which is not a
 * destination at all — opened from a bookmark it walks out of the app.
 *
 * So the shape is fixed and the back target is explicit (`back.to`), never
 * history-relative. Zones: 返回 + actions on top, identity (title/status/id)
 * below, facts in a quiet meta strip. Everything after this renders page body.
 */
export interface DetailHeroMetaItem {
  icon?: ReactNode;
  label: string;
  value: ReactNode;
}

export function DetailHeader({
  back,
  backPlacement = 'inside',
  eyebrow,
  title,
  subtitle,
  status,
  meta,
  actions,
}: {
  /** `to` is a path; the label names the destination, not the entity you came
   *  from —「运行记录」tells you where the button goes. */
  back: { label: string; to: string };
  backPlacement?: 'inside' | 'outside';
  eyebrow?: string;
  title: ReactNode;
  subtitle?: ReactNode;
  status?: ReactNode;
  meta?: DetailHeroMetaItem[];
  actions?: ReactNode;
}): JSX.Element {
  const backLink = (
    <Link className="detail-hero-back" to={back.to} aria-label={`返回${back.label}`}>
      <ArrowLeftOutlined aria-hidden="true" />
      <span>返回{back.label}</span>
    </Link>
  );
  const actionGroup = actions && <Space size={8} wrap>{actions}</Space>;

  return (
    <>
      {backPlacement === 'outside' && (
        <div className="detail-hero-toolbar">
          {backLink}
          {actionGroup}
        </div>
      )}
      <header className={`detail-hero${backPlacement === 'outside' ? ' detail-hero--external-back' : ''}`}>
        {backPlacement === 'inside' && (
          <div className="detail-hero-top">
            {backLink}
            {actionGroup}
          </div>
        )}

        <div className="detail-hero-identity">
          <div className="detail-hero-heading">
            {eyebrow && <span className="detail-hero-eyebrow">{eyebrow}</span>}
            <div className="detail-hero-title-row">
              <h1 className="detail-hero-title">{title}</h1>
              {status}
            </div>
            {subtitle && <div className="detail-hero-subtitle">{subtitle}</div>}
          </div>
        </div>

        {meta && meta.length > 0 && (
          <dl className="detail-hero-meta">
            {meta.map((item) => (
              <div className="detail-hero-meta-item" key={item.label}>
                <dt>{item.icon && <span className="detail-hero-meta-icon" aria-hidden="true">{item.icon}</span>}{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </header>
    </>
  );
}

/** A neutral, copy-ready run id. Both detail pages show one; the chip used to
 *  be a raw `<code>` that overflowed the header on narrow windows. */
export function DetailId({ id }: { id: string }): JSX.Element {
  return <code className="detail-hero-id" title={id}>{id}</code>;
}
