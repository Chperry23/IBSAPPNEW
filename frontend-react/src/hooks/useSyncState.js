import { useSyncExternalStore } from 'react';
import { getSyncState, subscribeSync } from '../services/syncRunner';

export default function useSyncState() {
  return useSyncExternalStore(subscribeSync, getSyncState, getSyncState);
}
