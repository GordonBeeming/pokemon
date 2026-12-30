#!/usr/bin/env bash
# Run against a signed-in local Browser.app page in the project profile.
# Usage: bash scripts/check-missing.sh <page-id> <binder-id>
# The binder needs an exact gap plus species, illustrator, set and energy gaps.
# Include an order and at least one open target.
# Wanted needs an illustrated card and a placed mark. This check makes no writes.
set -euo pipefail
page=${1:?Browser.app page id required}
binder=${2:?Binder id required}
origin=$(browser page eval "$page" 'location.origin' --raw)
[[ "$origin" =~ ^http://(localhost|127\.0\.0\.1):[0-9]+$ && "$binder" =~ ^[a-zA-Z0-9_-]+$ ]] || exit 2

flow=$(cat <<'JS'
(async () => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  function check(value, message) {
    if (!value) throw Error(location.pathname + ' ' + message)
  }
  const visible = selector => [...document.querySelectorAll(selector)].find(el => el.getClientRects().length)
  async function until(predicate) {
    for (let i = 0; i < 80; i++) {
      if (predicate()) return
      await wait(100)
    }
    throw Error('Timed out waiting for ' + predicate)
  }
  async function reachable(el) {
    el.scrollIntoView({block:'center', behavior:'instant'})
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const b = el.getBoundingClientRect()
    check(b.width >= 44 && b.height >= 44 && b.left >= -1 && b.right <= innerWidth + 1 &&
      el.contains(document.elementFromPoint(b.x + b.width/2, b.y + b.height/2)),
      'Unreachable: ' + el.outerHTML.slice(0,120) + JSON.stringify(b))
  }
  async function click(selector) {
    await until(() => visible(selector))
    const el = visible(selector)
    await reachable(el)
    el.click()
    await wait(300)
  }
  function fits() {
    check(document.documentElement.scrollWidth <= innerWidth, 'Horizontal overflow')
    for (const el of document.querySelectorAll('.wanted-item,.wanted-details,.wanted-filters,[role=dialog]')) {
      check(el.scrollWidth <= el.clientWidth + 1, 'Clipped ' + el.className)
    }
  }
  async function nav(path) {
    if (visible('[aria-label="More navigation"]')) await click('[aria-label="More navigation"]')
    await click('.nav-item[href^="/' + path + '"]')
    await until(() => location.pathname === '/' + path && visible('.wanted-item'))
    fits()
  }
  await until(() => visible('[aria-label="Binder tools"],a[href^="/wanted?"]'))
  const binder = location.pathname.split('/').pop()
  fits()
  if (visible('[aria-label="Binder tools"]')) await click('[aria-label="Binder tools"]')
  await reachable(visible('a[href^="/wanted?"][href*="' + binder + '"]'))
  await click('a[href^="/missing?"][href*="' + binder + '"]')
  await until(() => visible('.wanted-item'))
  const filters = '.wanted-filters '
  check(visible(filters + 'select').value === binder, 'Lost binder selection')
  fits()
  for (const el of document.querySelectorAll('.wanted-filters input,.wanted-filters select')) await reachable(el)
  async function checkSort() {
    const sort = document.querySelectorAll('.wanted-filters select')[2]
    const expected = location.pathname === '/wanted' ? 'pokedex' : 'binder'
    check(sort.value === expected, 'Unexpected default sort')
    const snapshot = () => [...document.querySelectorAll('.wanted-item')].map(el => el.innerText).join('|')
    const original = snapshot()
    for (const value of ['name',expected]) {
      sort.value = value
      sort.dispatchEvent(new Event('change',{bubbles:true}))
      await until(() => new URL(location.href).searchParams.get('sort') === value && visible('.wanted-item'))
      fits()
    }
    check(snapshot() === original, 'Default order changed after switching sorts')
  }
  await checkSort()
  const input = visible(filters + 'input[type=search]')
  async function search(value) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value)
    input.dispatchEvent(new Event('input',{bubbles:true}))
    await wait(300)
  }
  await search('no-match-xyz-942')
  await until(() => visible('.wanted-empty'))
  await search('')
  await until(() => visible('.wanted-item'))
  const placement = document.querySelectorAll('.wanted-filters select')[1]
  const items = () => document.querySelectorAll('.wanted-item').length
  const orders = () => document.querySelectorAll('.wanted-item .card-frame-order-badge').length
  const initial = items()
  const incoming = orders()
  check(incoming && initial > incoming, 'Fixture needs both orders and open targets')
  for (const value of ['ordered','not-placed','all']) {
    placement.value = value
    placement.dispatchEvent(new Event('change',{bubbles:true}))
    await until(() => new URL(location.href).searchParams.get('placement') === value)
    const count = value === 'ordered' ? incoming : value === 'all' ? initial : initial - incoming
    await until(() => items() === count && orders() === (value === 'not-placed' ? 0 : incoming))
    fits()
  }
  const links = [...document.querySelectorAll('a.missing-target')]
  for (const key of ['dex','artist','set','energy']) {
    const target = links.find(el => {
      const params = new URL(el.href).searchParams
      return key === 'set' ? params.has('language') && params.has('set') && params.get('set') !== '[]' : params.has(key)
    })
    check(target, 'No gallery for ' + key)
    await reachable(target)
  }
  await click('.wanted-item button.card-frame')
  await until(() => visible('[role=dialog]'))
  fits()
  await click('[role=dialog] [aria-label="Close"]')
  await click('.wanted-item a[href*="artist="]')
  await until(() => location.pathname === '/catalogue' && new URL(location.href).searchParams.get('artist'))
  fits()
  function fullColour() {
    const images = document.querySelectorAll('.wanted-art img')
    check(images.length, 'Missing images')
    for (const img of images) check(getComputedStyle(img).opacity === '1', 'Dimmed preview')
  }
  await nav('missing')
  await click('.wanted-item a[href*="energy="]')
  await until(() => location.pathname === '/catalogue' && new URL(location.href).searchParams.get('energy'))
  fits()
  await nav('wanted')
  check(!visible('.wanted-toggle') && !location.search.includes('includeUnfilled'), 'Obsolete target toggle')
  await checkSort()
  fullColour()
  check(document.body.innerText.includes('✅'), 'Missing placement tick')
  check(!document.body.innerText.includes('Wanted marks stay'), 'Obsolete reminder')
  await reachable(visible('.wanted-remove'))
  await nav('missing')
  await checkSort()
  check(visible(filters + 'select').value === 'all', 'Expected all binders')
  fullColour()
  return 'passed'
})()
JS
)
for size in 390x844 844x390 768x1024 1024x768 1440x960; do
  browser page resize "$page" --viewport "$size"
  browser page navigate "$page" "$origin/binders/$binder"
  result=$(browser page eval "$page" "$flow" --raw)
  echo "$size $result"
  [[ "$result" == passed ]] || exit 1
done
