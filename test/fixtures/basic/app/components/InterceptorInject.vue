<script setup lang="ts">
const injected = useState<string | undefined>('interceptor-injected')

const request = useFetch('/api/hello', {
  key: 'interceptor-inject',
  onRequest: () => { injected.value = inject('interceptor-value', undefined) },
})

onServerPrefetch(() => request)
</script>

<template>
  <div />
</template>
