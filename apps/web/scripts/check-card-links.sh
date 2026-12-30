#!/usr/bin/env bash
# Run with a signed-in local Browser.app page and a binder with activity.
# Requires local shelf, set, illustrator and trainer data. Does not change the collection.
set -eu
page=${1:?Browser.app page id}
binder=${2:?Binder id}
origin=$(browser page eval "$page" 'location.origin' --raw)
[[ "$origin" =~ ^http://(localhost|127\.0\.0\.1):[0-9]+$ && "$binder" =~ ^[a-zA-Z0-9_-]+$ ]] || exit 2
check=$(cat <<'JS'
(async () => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const assert = (ok, msg) => { if (!ok) throw Error(location.pathname + ' ' + msg) }
  const until = async fn => {
    for (let i=0; i<80; i++) {
      if (fn()) return
      await wait(80)
    }
    throw Error(location.href+' '+fn)
  }
  const path = location.pathname
  const selector = {
    '/pokedex': '.pokedex-grid a[data-dex="43"]',
    '/illustrators': 'a.illustrator-open',
    '/trainers': 'a.illustrator-open',
    '/sets': 'a.set-row-link',
    '/binders': 'a.binder-tile',
    '/': '.shelf-cards a.card-frame',
    '/catalogue': '.catalogue-grid a.card-frame'
  }[path] || (path.endsWith('/activity') ? '.binder-activity-grid a.card-frame' : '.binder-breadcrumb a')
  await until(()=>document.querySelector(selector))
  const a = document.querySelector(selector)
  const source = location.href
  const target = new URL(a.href)
  assert(target.origin===location.origin && target.href!==source && !target.hash,'Invalid destination')
  const key = {'/pokedex':'dex','/sets':'set','/illustrators':'artist','/trainers':'trainer','/catalogue':'card'}[path]
  if(key) assert(target.pathname==='/catalogue' && target.searchParams.get(key),'Missing gallery filter')
  if(path==='/pokedex') assert(target.searchParams.get('dex')==='43','Wrong species')
  assert(!a.querySelector('button,a,input'),'Nested control')
  a.scrollIntoView({block:'center',behavior:'instant'})
  await wait(180)
  const b=a.getBoundingClientRect()
  assert(b.width>=44 && b.height>=44 && b.left>=-1 && b.right<=innerWidth+1 &&
    a.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)), 'Unreachable '+selector+JSON.stringify(b))
  assert(document.documentElement.scrollWidth<=innerWidth,'Overflow')
  // Observe cancellation after the router handles the event. Prevent only the
  // browser default: an untrusted event cannot emulate a physical tab gesture.
  for(const [type,options] of [['auxclick',{button:1}],['click',{metaKey:true}],['click',{ctrlKey:true}]]) {
    let allowed = false
    const observe = event => {
      allowed = !event.defaultPrevented
      event.preventDefault()
    }
    window.addEventListener(type,observe,{once:true})
    a.dispatchEvent(new MouseEvent(type,{...options,bubbles:true,cancelable:true}))
    assert(allowed,type+' intercepted')
  }
  await wait(80)
  assert(location.href===source,'Modified click changed the source')
  const scroll = window.scrollY
  a.click()
  await until(()=>location.pathname===target.pathname && (!key || new URL(location.href).searchParams.get(key)===target.searchParams.get(key)))
  if(target.searchParams.has('card')) await until(()=>document.querySelector('[role=dialog]'))
  return 'passed '+scroll
})()
JS
)
for size in 390x844 844x390 768x1024 1024x768 1440x960; do
  browser page resize "$page" --viewport "$size"
  for path in pokedex illustrators trainers sets binders "binders/$binder" "binders/$binder/activity" "" catalogue; do
    browser page navigate "$page" "$origin/$path"
    sleep .45
    if [[ $path == pokedex && $size == 1440x960 ]]; then
      # Open the actual href independently of the event interception check below.
      browser page wait "$page" --selector 'a[data-dex="7"]'
      href=$(browser page eval "$page" 'document.querySelector("a[data-dex=\"7\"]").href' --raw)
      opened=$(browser page popup "$page" "$href")
      [[ "$opened" =~ ^Opened[[:space:]](p[0-9]+) ]] || exit 1
      tab=${BASH_REMATCH[1]}
      browser page wait "$tab" --js 'location.pathname==="/catalogue" && new URL(location.href).searchParams.get("dex")==="7" && document.querySelector("h1")?.textContent.includes("Squirtle")'
      browser page close "$tab"
      browser page wait "$page" --js 'location.pathname==="/pokedex"'
    fi
    result=$(browser page eval "$page" "$check" --raw)
    if [[ $path == pokedex || $path == sets ]]; then
      sleep .3
      browser page eval "$page" 'history.back()'
      browser page wait "$page" --js "location.pathname === '/$path' && new URL(location.href).searchParams.has('$([[ $path == sets ]] && echo set || echo dex)')"
      if [[ $path == pokedex ]]; then
        y=${result#passed }
        [[ $y =~ ^[0-9]+([.][0-9]+)?$ ]] || exit 1
        browser page wait "$page" --js "document.activeElement.dataset.dex==='43' && Math.abs(scrollY - $y) < 2"
      fi
    fi
    echo "$size /$path $result"
    [[ "$result" == passed\ * ]] || exit 1
  done
done
