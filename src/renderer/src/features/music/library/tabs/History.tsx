// Library → History: songs by when they were last played (day headers), with play counts.
import { useMemo } from 'react'
import { History as HistoryIcon } from 'lucide-react'
import { timeAgo } from '@/lib/utils'
import { useCollection } from '@/stores/db'
import { EmptyState } from '@/components/ui/misc'
import { SongList } from '../SongList'

export function HistoryTab(): React.JSX.Element {
  const all = useCollection('songs')
  const played = useMemo(() => all.filter((s) => s.playedAt), [all])
  return (
    <SongList
      songs={played}
      listKey="history"
      lockedSort="played"
      inset="px-6 max-md:px-3"
      meta={(s) => (s.playedAt ? `Played ${timeAgo(s.playedAt)}${s.plays ? ` · ${s.plays} ${s.plays === 1 ? 'play' : 'plays'}` : ''}` : null)}
      empty={<EmptyState icon={<HistoryIcon />} title="Nothing played yet" body="Songs you listen to show up here, newest first." />}
    />
  )
}
