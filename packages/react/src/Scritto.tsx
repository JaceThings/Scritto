'use client';

import '@scritto/core';
import { type ScrittoProps, type Scritto as ScrittoElement, BROWSER } from '@scritto/core';
import { type HTMLAttributes, useEffect, useLayoutEffect, useRef } from 'react';

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const useIsomorphicLayoutEffect = BROWSER ? useLayoutEffect : useEffect;

type Props = ScrittoProps & HTMLAttributes<HTMLElement>;
const Scritto = ({ value, trend = 0, transition, respectMotionPreference = true, bounce = false, edgeFade = 'auto', animated = true, className, ...rest }: Props) => {
  const ref = useRef<ScrittoElement>(null);
  const isMounted = useRef(false);

  useIsomorphicLayoutEffect(() => {
    if (ref.current) ref.current.update(value, isMounted.current && animated);
    if (!isMounted.current) isMounted.current = true;
  }, [value]);

  useIsomorphicLayoutEffect(() => {
    if (ref.current) ref.current.setOptions({ trend, transition, respectMotionPreference, bounce, edgeFade });
  }, [trend, transition, respectMotionPreference, bounce, edgeFade]);

  return (
    <scritto-text
      role="img"
      aria-label={value + ''}
      class={className}
      {...rest}
      ref={ref}
      suppressHydrationWarning
      dangerouslySetInnerHTML={{ __html: BROWSER ? '' : escapeHtml(value + '') }}
    />
  );
};

export default Scritto;
