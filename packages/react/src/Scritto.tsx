'use client';

import '@scritto/core';
import { type ScrittoProps, type Scritto as ScrittoElement, BROWSER } from '@scritto/core';
import { type HTMLAttributes, type Ref, useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react';

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const useIsomorphicLayoutEffect = BROWSER ? useLayoutEffect : useEffect;

type Props = ScrittoProps & HTMLAttributes<HTMLElement> & { ref?: Ref<ScrittoElement> };
const Scritto = ({ value, trend = 0, transition, respectMotionPreference = true, bounce = false, edgeFade = 'auto', animated = true, className, ref, ...rest }: Props) => {
  const el = useRef<ScrittoElement>(null);
  const isMounted = useRef(false);

  // React 19 hands the ref over as a prop. React 18 never passes it on.
  useImperativeHandle(ref, () => el.current!, []);

  useIsomorphicLayoutEffect(() => {
    if (el.current) el.current.update(value, isMounted.current && animated);
    if (!isMounted.current) isMounted.current = true;
  }, [value]);

  useIsomorphicLayoutEffect(() => {
    if (el.current) el.current.setOptions({ trend, transition, respectMotionPreference, bounce, edgeFade });
  }, [trend, transition, respectMotionPreference, bounce, edgeFade]);

  return (
    <scritto-text
      role="img"
      aria-label={value + ''}
      class={className}
      {...rest}
      ref={el}
      suppressHydrationWarning
      dangerouslySetInnerHTML={{ __html: BROWSER ? '' : escapeHtml(value + '') }}
    />
  );
};

export default Scritto;
