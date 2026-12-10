<script setup lang="ts">
import Icon from './Icon.vue'

const props = withDefaults(
  defineProps<{
    icon: string
    label: string
    description: string
    checked: boolean
    ariaLabel?: string
  }>(),
  { ariaLabel: '' }
)

const emit = defineEmits<{ toggle: [] }>()
</script>

<template>
  <div class="settingrow">
    <span class="ico"><Icon :name="props.icon" :size="15" /></span>
    <div class="body">
      <div class="lab">{{ props.label }}</div>
      <div class="sub">{{ props.description }}</div>
    </div>
    <button
      class="switch"
      :class="{ on: props.checked }"
      role="switch"
      :aria-checked="props.checked"
      :aria-label="props.ariaLabel || props.label"
      @click="emit('toggle')"
    />
  </div>
</template>

<style scoped>
.switch {
  position: relative;
  flex: none;
}
.switch::before {
  content: '';
  position: absolute;
  inset: -9px 0;
}
</style>
