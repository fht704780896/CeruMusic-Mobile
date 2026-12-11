<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { resolveTrackArtwork, safeArtworkUrl } from '@/core/artwork'
import type { Track } from '@/core/track'
const props = withDefaults(defineProps<{ track: Track; eager?: boolean; alt?: string; size?: number }>(), { eager:false, alt:'', size:500 })
const element = ref<HTMLImageElement>(), url = ref('/default-cover.png')
let visible = false, sequence = 0, observer: IntersectionObserver | undefined, retry = false
async function refresh(force = false): Promise<void> {
  const id = ++sequence, track = props.track
  const supplied = safeArtworkUrl(track.artwork, props.size)
  if (!force) url.value = supplied || (/^(data:|blob:)/.test(track.artwork) ? track.artwork : '/default-cover.png')
  // Normalize once to the canonical 500px URL so a 150px list never downgrades the stored artwork.
  const canonical = safeArtworkUrl(track.artwork, 500)
  if (canonical && !force && track.artwork !== canonical) track.artwork = canonical
  if (!visible || (!force && supplied)) return
  const result = await resolveTrackArtwork(track, force, props.size)
  if (id !== sequence || track !== props.track || !result) return
  url.value = result
}
function imageError(): void {
  url.value = '/default-cover.png'
  if (!retry) { retry = true; void refresh(true) }
}
watch(() => [props.track.pluginId, props.track.providerId, props.track.id, props.track.artwork, props.size], () => { retry = false; void refresh() }, { immediate:true })
onMounted(() => {
  if (props.eager || !('IntersectionObserver' in window)) { visible = true; void refresh(); return }
  observer = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) { visible = true; observer?.disconnect(); void refresh() } }, { rootMargin:'120px' })
  if (element.value) observer.observe(element.value)
})
onBeforeUnmount(() => { sequence++; observer?.disconnect() })
</script>
<template><img ref="element" :src="url" :alt="alt" :loading="eager ? 'eager' : 'lazy'" decoding="async" referrerpolicy="no-referrer" @error="imageError" /></template>
