import { forwardRef, type ReactNode } from 'react'
import { motion, type HTMLMotionProps } from 'motion/react'
import { cn } from '@/lib/utils'
import { springSnappy } from '@/lib/motion'
import { Spinner } from './misc'

type Variant = 'primary' | 'accent' | 'secondary' | 'ghost' | 'outline' | 'danger' | 'glass'
type Size = 'xs' | 'sm' | 'md' | 'lg'

// Deep Carbon look (styles.css): accent fills keep their colour with clay depth and a liquid
// glow; everything else is clay — raised, lifting on hover, pressed in on :active.
const GLASS_DEPTH = 'shadow-[0_4px_12px_-4px_rgb(0_0_0/0.5),inset_0_1px_0_rgb(255_255_255/0.08)]'
const variants: Record<Variant, string> = {
  primary: 'clay-accent bg-grad text-white',
  accent: 'clay-accent bg-accent text-accent-fg',
  secondary: 'clay-btn text-fg',
  glass: `glass text-fg transition-[background,color,box-shadow] duration-200 hover:bg-white/[0.07] ${GLASS_DEPTH}`,
  ghost: 'clay-ghost text-fg-2 hover:text-fg',
  outline: 'clay-ghost border border-line-strong text-fg hover:border-transparent',
  danger: 'clay-btn clay-danger text-danger'
}

const sizes: Record<Size, string> = {
  xs: 'h-6 px-2 text-[11px] gap-1 rounded-md',
  sm: 'h-7.5 px-2.5 text-[12px] gap-1.5 rounded-lg',
  md: 'h-9 px-3.5 text-[13px] gap-2 rounded-[10px]',
  lg: 'h-11 px-5 text-[14px] gap-2 rounded-xl'
}

export interface ButtonProps extends Omit<HTMLMotionProps<'button'>, 'children'> {
  variant?: Variant
  size?: Size
  icon?: ReactNode
  iconRight?: ReactNode
  loading?: boolean
  children?: ReactNode
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', icon, iconRight, loading, disabled, className, children, ...rest },
  ref
) {
  return (
    <motion.button
      ref={ref}
      whileTap={disabled || loading ? undefined : { scale: 0.96 }}
      transition={springSnappy}
      disabled={disabled || loading}
      className={cn(
        'relative inline-flex shrink-0 select-none items-center justify-center font-medium whitespace-nowrap disabled:pointer-events-none disabled:opacity-45',
        variants[variant],
        sizes[size],
        className
      )}
      {...rest}
    >
      {loading ? <Spinner className="size-3.5" /> : icon}
      {children}
      {iconRight}
    </motion.button>
  )
})

export interface IconButtonProps extends Omit<HTMLMotionProps<'button'>, 'children'> {
  children?: ReactNode
  label: string
  size?: 'xs' | 'sm' | 'md' | 'lg'
  variant?: 'ghost' | 'glass' | 'secondary' | 'primary' | 'accent'
  active?: boolean
}

const iconSizes = { xs: 'size-6 rounded-md', sm: 'size-7 rounded-lg', md: 'size-8.5 rounded-[10px]', lg: 'size-10 rounded-full' }

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, size = 'md', variant = 'ghost', active, className, children, ...rest },
  ref
) {
  // `active` latches the button: pressed in, its icon lit in the accent (accent fills just press in).
  const lit = active && (variant === 'ghost' || variant === 'glass' || variant === 'secondary')
  return (
    <motion.button
      ref={ref}
      aria-label={label}
      title={label}
      whileTap={{ scale: 0.9 }}
      transition={springSnappy}
      data-on={active ? 'true' : undefined}
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center disabled:opacity-40 disabled:pointer-events-none',
        iconSizes[size],
        variant === 'ghost' && 'clay-ghost',
        variant === 'glass' && `glass transition-[background,color,box-shadow] duration-200 hover:bg-white/[0.08] ${GLASS_DEPTH}`,
        variant === 'secondary' && 'clay-btn',
        variant === 'primary' && 'clay-accent bg-grad text-white',
        variant === 'accent' && 'clay-accent bg-accent text-accent-fg',
        (variant === 'ghost' || variant === 'glass' || variant === 'secondary') && (lit ? 'glow-accent' : 'text-fg-2 hover:text-fg'),
        lit && variant === 'glass' && 'bg-white/[0.1] shadow-[inset_0_2px_5px_rgb(0_0_0/0.45)]',
        className
      )}
      {...rest}
    >
      {children}
    </motion.button>
  )
})

/** Rounded clay chip like “Create Image” / “Brainstorm”; active = pressed in with a lit label. */
export function Chip({
  icon,
  children,
  active,
  className,
  ...rest
}: { icon?: ReactNode; active?: boolean; children?: ReactNode } & Omit<HTMLMotionProps<'button'>, 'children'>): React.JSX.Element {
  return (
    <motion.button
      whileTap={{ scale: 0.96 }}
      transition={springSnappy}
      data-on={active ? 'true' : undefined}
      className={cn('clay-btn inline-flex h-7.5 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium', active ? 'glow-accent' : 'text-fg-2 hover:text-fg', className)}
      {...rest}
    >
      {icon && <span className="grid size-3.5 place-items-center [&>svg]:size-3.5">{icon}</span>}
      {children}
    </motion.button>
  )
}
