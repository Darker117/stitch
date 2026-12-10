// Computers (linked PCs) and the llama.cpp text engine, kept live from main-process events.
import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import type { IncomingTransfer, ModelTransfer } from '@shared/cluster-models'
import type { SyncView } from '@shared/cluster-sync'
import type { ClusterStatus, LlamaStatus } from '@shared/ipc'
import { invoke, on } from '@/lib/api'

interface ClusterState {
  status: ClusterStatus | null
  llama: LlamaStatus | null
  /** Model copies / downloads onto linked PCs (see useTransfers). */
  transfers: ModelTransfer[]
  /** Node: what linked mains are putting on this PC (see useIncoming). */
  incoming: IncomingTransfer[]
  /** Content sync with each linked PC (see useSync). */
  sync: SyncView[] | null
  set: (s: ClusterStatus) => void
  refresh: () => Promise<void>
}

let subscribed = false
/** One subscription to the engines' events, whichever part of the app reads them first. */
function subscribe(set: (s: Partial<ClusterState>) => void): void {
  if (subscribed) return
  subscribed = true
  on('cluster:changed', (status) => set({ status, ...(status.sync ? { sync: status.sync } : {}) }))
  on('cluster:sync', (sync) => set({ sync }))
  on('llama:status', (llama) => set({ llama }))
  void invoke('llama:status').then((llama) => set({ llama }))
}

export const useCluster = create<ClusterState>((set) => ({
  status: null,
  llama: null,
  transfers: [],
  incoming: [],
  sync: null,
  set: (status) => set({ status, ...(status.sync ? { sync: status.sync } : {}) }),
  refresh: async () => {
    subscribe(set)
    const status = await invoke('cluster:status')
    set({ status, ...(status.sync ? { sync: status.sync } : {}) })
  }
}))

/**
 * Live cluster status for a mounted page. Asking for the status also keeps this PC's hardware
 * sampling on (the main process stops sampling a minute after the last ask).
 */
export function useClusterLive(): ClusterStatus | null {
  const status = useCluster((s) => s.status)
  const refresh = useCluster((s) => s.refresh)
  useEffect(() => {
    void refresh()
    const t = setInterval(() => void refresh(), 25_000)
    return () => clearInterval(t)
  }, [refresh])
  return status
}

/** The text engine's live status (a page that shows it needs no other subscription). */
export function useLlama(): LlamaStatus | null {
  useEffect(() => subscribe(useCluster.setState), [])
  return useCluster((s) => s.llama)
}

let transfersFollowed = false

/** Live model transfers onto linked PCs (all, or one PC's). */
export function useTransfers(nodeId?: string): ModelTransfer[] {
  const list = useCluster((s) => s.transfers)
  useEffect(() => {
    if (transfersFollowed) return
    transfersFollowed = true
    on('cluster:transfers', (transfers) => useCluster.setState({ transfers }))
    void invoke('cluster:transfers')
      .then((transfers) => useCluster.setState({ transfers }))
      .catch(() => {})
  }, [])
  return useMemo(() => (nodeId ? list.filter((t) => t.nodeId === nodeId) : list), [list, nodeId])
}

/** Linked PCs that are online now (for "Install on"); asks for the status once if nobody has. */
export function useOnlineNodes(): { id: string; name: string }[] {
  const status = useCluster((s) => s.status)
  const refresh = useCluster((s) => s.refresh)
  useEffect(() => {
    if (!useCluster.getState().status) void refresh().catch(() => {})
  }, [refresh])
  return useMemo(() => (status?.role === 'main' ? status.nodes.filter((n) => n.state === 'online').map((n) => ({ id: n.id, name: n.name })) : []), [status])
}

let incomingFollowed = false

/** Node: copies / downloads linked mains are putting on this PC (live). */
export function useIncoming(): IncomingTransfer[] {
  const list = useCluster((s) => s.incoming)
  useEffect(() => {
    if (incomingFollowed) return
    incomingFollowed = true
    on('cluster:incoming', (incoming) => useCluster.setState({ incoming }))
    void invoke('cluster:incoming')
      .then((incoming) => useCluster.setState({ incoming }))
      .catch(() => {})
  }, [])
  return list
}

/** Content sync with one linked PC (by its id: a node on the main, a main on a node), live. */
export function useSync(peerId: string): SyncView | undefined {
  const list = useCluster((s) => s.sync)
  useEffect(() => {
    subscribe(useCluster.setState)
    if (!useCluster.getState().sync) void invoke('cluster:sync').then((sync) => useCluster.setState({ sync })).catch(() => {})
  }, [])
  return useMemo(() => list?.find((v) => v.peerId === peerId), [list, peerId])
}
