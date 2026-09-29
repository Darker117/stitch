// Every motion component under an exiting AnimatePresence child takes part in its exit, and the child only
// leaves once all of them are done. The music pages are full of motion (rows, players, the Create form), so
// their contents sit in an island: the page or panel that leaves fades out as one piece and is never held up
// by something inside it.
import { Fragment, type ReactNode } from 'react'
import { AnimatePresence } from 'motion/react'

export function PresenceIsland({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <AnimatePresence initial={false}>
      <Fragment key="island">{children}</Fragment>
    </AnimatePresence>
  )
}
