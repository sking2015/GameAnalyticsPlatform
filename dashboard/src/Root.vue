<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ElButton } from 'element-plus'
import Dashboard from './App.vue'

const auth = `${import.meta.env.BASE_URL}api/v1/admin/auth`
const state = ref<'checking' | 'login' | 'dashboard'>('checking')
const username = ref('')
const password = ref('')
const busy = ref(false)
const error = ref('')

function show(view: 'login' | 'dashboard') {
  state.value = view
  error.value = ''
  const path = view === 'login' ? `${import.meta.env.BASE_URL}login` : import.meta.env.BASE_URL
  if (location.pathname !== path) history.replaceState(null, '', path)
}

async function checkSession() {
  try {
    const response = await fetch(`${auth}/status`)
    show(response.ok ? 'dashboard' : 'login')
    if (!response.ok && response.status !== 401) error.value = '暂时无法检查登录状态，请重试。'
  } catch {
    show('login')
    error.value = '无法连接服务，请重试。'
  }
}

async function signIn() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const response = await fetch(`${auth}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: username.value, password: password.value }),
    })
    if (response.ok) show('dashboard')
    else if (response.status === 429) error.value = '登录尝试过多，请稍后重试。'
    else if (response.status === 401) error.value = '用户名或密码错误。'
    else if (response.status === 400) error.value = '请输入有效的用户名和密码。'
    else error.value = '登录失败，请稍后重试。'
  } catch {
    error.value = '无法连接服务，请重试。'
  } finally {
    password.value = ''
    busy.value = false
  }
}

async function signOut() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const response = await fetch(`${auth}/logout`, { method: 'POST' })
    if (response.ok || response.status === 401) show('login')
    else error.value = '退出失败，请重试。'
  } catch {
    error.value = '无法连接服务，请重试。'
  } finally {
    busy.value = false
  }
}

onMounted(checkSession)
</script>

<template>
  <Dashboard
    v-if="state === 'dashboard'"
    :signing-out="busy" :auth-error="error"
    @sign-out="signOut" @unauthorized="show('login')"
  />
  <main v-else class="login-screen">
    <form v-if="state === 'login'" class="login-panel" @submit.prevent="signIn">
      <h1>游戏数据看板</h1>
      <label>用户名<input v-model="username" name="username" autocomplete="username" required autofocus></label>
      <label>密码<input v-model="password" name="password" type="password" autocomplete="current-password" required></label>
      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <ElButton type="primary" native-type="submit" :loading="busy">登录</ElButton>
    </form>
    <p v-else role="status">正在检查登录状态…</p>
  </main>
</template>
