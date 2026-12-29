import React from 'react';

interface SettingSectionProps {
  title: string;
  description?: string;
  children: React.ReactNode;
  id?: string;
}

// A 15px medium heading, then the rows straight on the page, no card around them.
export default function SettingSection({ title, description, children, id }: SettingSectionProps) {
  return (
    <section id={id}>
      <div className="mb-item">
        <h2 className="text-title font-medium text-ink">{title}</h2>
        {description && (
          <p className="text-sm text-ink-solid-muted mt-bond">{description}</p>
        )}
      </div>
      <div>{children}</div>
    </section>
  );
}
