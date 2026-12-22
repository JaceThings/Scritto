<script lang="ts">
  import '@scritto/core';
  import { type ScrittoProps, type Scritto as ScrittoElement } from '@scritto/core';
  import type { HTMLAttributes } from 'svelte/elements';
  import { onMount, untrack } from 'svelte';

  const {
    value,
    trend = 0,
    transition,
    respectMotionPreference = true,
    bounce = false,
    edgeFade = 'auto',
    animated = true,
    ...rest
  }: ScrittoProps & HTMLAttributes<HTMLElement> = $props();

  // Rendered once and left to the element after that: emptied in the browser, it would take the server's text with it.
  const initial = untrack(() => value);

  let text = $state<ScrittoElement>()!;
  let isMounted = false;

  $effect(() => {
    text.update(
      value,
      untrack(() => isMounted && animated),
    );
  });

  $effect(() => {
    text.setOptions({ trend, transition, respectMotionPreference, bounce, edgeFade });
  });

  onMount(() => {
    isMounted = true;
  });
</script>

<scritto-text bind:this={text} role="img" aria-label={value} {...rest}>
  {initial}
</scritto-text>
