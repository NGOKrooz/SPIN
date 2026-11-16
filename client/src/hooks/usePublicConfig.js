import { useQuery } from '@tanstack/react-query';
import { configAPI } from '../services/api';

// Server settings the signed-out pages need (e.g. whether self-registration is
// open). The server enforces them regardless; this only shapes the UI.
export function usePublicConfig() {
  return useQuery({
    queryKey: ['publicConfig'],
    queryFn: configAPI.getPublic,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });
}

// Staging without an email provider: reset and invitation emails cannot be sent.
export const emailUnavailable = (config) => Boolean(config && config.emailDeliveryAvailable === false);

export const isInviteOnly =(config) => Boolean(config && config.registrationMode === 'invite_only');
