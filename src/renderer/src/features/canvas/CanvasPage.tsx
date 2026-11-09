// /canvas = the projects page, /canvas/:id = the editor (`CanvasEditor.tsx`). Leaving the editor saves what's pending.
import { useEffect } from 'react'
import { useParams } from 'react-router'
import { Page } from '@/components/shell/page'
import { CanvasEditor } from './CanvasEditor'
import { CanvasHome } from './CanvasHome'
import { closeCanvas } from './store'
import './canvas.css'

export function CanvasPage(): React.JSX.Element {
  const { id } = useParams()
  useEffect(() => {
    if (!id) return
    return () => void closeCanvas()
  }, [id])
  if (!id) return <CanvasHome />
  return (
    <Page scroll={false}>
      <CanvasEditor key={id} id={id} />
    </Page>
  )
}
