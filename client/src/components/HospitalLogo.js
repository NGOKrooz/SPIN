import React, { useState } from 'react';
import { Stethoscope } from 'lucide-react';
import { cn } from '../lib/utils';
import { resolveApiAssetUrl } from '../services/api';

// Hospital logo with SPIN's mark as the fallback when no logo is configured
// (or it fails to load).
export default function HospitalLogo({ organization, className = 'h-10 w-10' }) {
  const [failed, setFailed] = useState(false);
  const src = organization && organization.logoUrl ? resolveApiAssetUrl(organization.logoUrl) : null;

  if (src && !failed) {
    return (
      <img
        src={src}
        alt={`${organization.shortName || organization.name} logo`}
        className={cn('rounded-lg bg-white object-contain', className)}
        onError={() => setFailed(true)}
      />
    );
  }

  return (
    <div className={cn('hospital-gradient flex items-center justify-center rounded-lg', className)} aria-hidden="true">
      <Stethoscope className="h-1/2 w-1/2 text-white" />
    </div>
  );
}
