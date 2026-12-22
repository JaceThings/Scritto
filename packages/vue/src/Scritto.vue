<script lang="ts" setup>
import '@scritto/core';
import { type Scritto as ScrittoElement, type EdgeFade, type Transition, type Trend, type Value, BROWSER } from '@scritto/core';
import { onMounted, ref, watch } from 'vue';

// Spelled out rather than extended from ScrittoProps: Vue only declares the props its compiler can see.
interface Props {
  value: Value;
  animated?: boolean;
  trend?: Trend;
  transition?: Partial<Transition>;
  respectMotionPreference?: boolean;
  bounce?: boolean;
  edgeFade?: EdgeFade;
}

const props = withDefaults(defineProps<Props>(), {
  animated: true,
  trend: 0,
  respectMotionPreference: true,
  bounce: false,
  edgeFade: 'auto',
});

const el = ref<ScrittoElement>();
let isMounted = false;

const applyOptions = () => {
  el.value?.setOptions({
    trend: props.trend,
    transition: props.transition,
    respectMotionPreference: props.respectMotionPreference,
    bounce: props.bounce,
    edgeFade: props.edgeFade,
  });
};

watch(
  () => props.value,
  (newValue) => {
    el.value?.update(newValue, isMounted && props.animated);
  },
);

watch(
  () => [props.trend, props.transition, props.respectMotionPreference, props.bounce, props.edgeFade],
  applyOptions,
  { deep: true },
);

onMounted(() => {
  applyOptions();
  el.value?.update(props.value, false);
  isMounted = true;
});
</script>

<template>
  <scritto-text
    ref="el"
    v-bind="BROWSER ? $attrs : { ...$attrs, textContent: (value ?? '') + '' }"
    role="img"
    :aria-label="(value ?? '') + ''"
  />
</template>
