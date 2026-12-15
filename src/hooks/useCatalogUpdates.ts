import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { watchCatalogUpdates } from '@/lib/catalogUpdates';

export function CatalogUpdates({ standbyTicket = false }: { standbyTicket?: boolean }) {
  const client = useQueryClient();
  useEffect(() => watchCatalogUpdates(client, standbyTicket), [client, standbyTicket]);
  return null;
}
