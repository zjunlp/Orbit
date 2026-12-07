/** Title block of a top-level page: what it is, one line on what it is for, optional actions. */
export function PageHeader({
  title,
  description,
  meta,
  children,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  meta?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <header className="page-header">
      <div className="page-header-text">
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {(meta || children) && (
        <div className="page-header-actions">
          {meta && <div className="page-header-meta">{meta}</div>}
          {children}
        </div>
      )}
    </header>
  );
}
