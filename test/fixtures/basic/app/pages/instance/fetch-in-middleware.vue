<script setup lang="ts">
definePageMeta({
  middleware: async () => {
    const request = useFetch('/api/hello', { key: 'fetch-in-middleware', onRequest: () => { useRequestHeader('x-user') } })
    const user = useState('user-after-fetch', () => useRequestHeader('x-user'))
    await request
    useState('user-after-await', () => user.value)
  },
})

const before = useState('user-after-fetch')
const after = useState('user-after-await')
</script>

<template>
  <p>{{ before }} {{ after }}</p>
</template>
