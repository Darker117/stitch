// Library → Trash: trashed songs. Restore, delete forever (optionally with their files), or empty the trash.
import { useMemo } from 'react'
import { Trash2 } from 'lucide-react'
import { useCollection } from '@/stores/db'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/misc'
import { openLibraryDialog } from '../dialogs'
import { SongList } from '../SongList'

export function TrashTab(): React.JSX.Element {
  const all = useCollection('songs')
  const trashed = useMemo(() => all.filter((s) => s.trashedAt), [all])
  return (
    <SongList
      songs={trashed}
      trashed
      listKey="trash"
      inset="px-6 max-md:px-3"
      title={<p className="text-[12px] text-fg-3">Songs here are out of your lists. Restore them, or delete them for good.</p>}
      titleRight={
        trashed.length > 0 && (
          <Button variant="danger" size="sm" className="rounded-full" icon={<Trash2 className="size-3.5" />} onClick={() => openLibraryDialog({ kind: 'delete-forever', songIds: trashed.map((s) => s.id) })}>
            Empty trash
          </Button>
        )
      }
      empty={<EmptyState icon={<Trash2 />} title="The trash is empty" body="Songs you move to the trash wait here until you delete them for good." />}
    />
  )
}
