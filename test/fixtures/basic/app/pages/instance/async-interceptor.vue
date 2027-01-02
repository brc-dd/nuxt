<script setup lang="ts">
const user = useState<string | null | undefined>('interceptor-user')

provide('interceptor-value', 'provided')

const request = useFetch('/api/hello', {
  key: 'async-interceptor',
  onRequest: async () => {
    await new Promise(resolve => setTimeout(resolve, 10))
    user.value = tryUseNuxtApp() ? useRequestHeader('x-user') : null
  },
})

onServerPrefetch(() => request)
</script>

<template>
  <InterceptorInject />
</template>
