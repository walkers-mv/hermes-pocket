import { useMemo } from 'react';
import { useApp } from '@/lib/AppContext';
import { InboxClient } from '@/lib/inbox';

/** The Inbox client for the current pairing (null when unpaired). */
export function useInboxClient(): InboxClient | null {
  const { creds } = useApp();
  return useMemo(() => (creds ? new InboxClient(creds.baseUrl, creds.token) : null), [creds]);
}
