# Direct Gateway start from a systemd unit, before and after the PR.
# old = merge base ea8092742212, new = PR head ff94baacc835. dist/entry.js is a stand-in for the Gateway.
D=$(cd "$(dirname "$0")" && pwd); N=${NODE:-node}
unit() { # name, folder, extra unit properties
  n=$1; v=$2; shift 2
  systemd-run --user --quiet --unit=$n -p StandardOutput=file:$D/$n.out "$@" $N --max-old-space-size=512 $D/$v/openclaw.mjs gateway run
  for i in $(seq 40); do [ -s $D/$n.out ] && break; sleep .1; done
  echo "$n: MainPID=$(systemctl --user show -P MainPID $n) $(head -1 $D/$n.out)"
  systemctl --user stop $n; echo "   after stop: $(tail -1 $D/$n.out), result $(systemctl --user show -P Result $n)"
}
for v in old new; do cp $D/info.js $D/$v/dist/entry.js; done
unit arena-old old; unit arena-new new; unit arena-new-own-value new -p Environment=MALLOC_ARENA_MAX=4
for v in old new; do cp $D/work.mjs $D/$v/dist/entry.js; done
for r in 1 2 3; do for v in old new; do
  systemd-run --user --quiet --wait --collect -p StandardOutput=append:$D/load-$v.out -p Environment="LAB_WORKERS=16 LAB_IDLE=4000 LAB_JS=5 LAB_ROUNDS=40" $N --expose-gc $D/$v/openclaw.mjs gateway run
  echo "load $v $r $(tail -1 $D/load-$v.out | grep -o '"idle":{[^}]*}')"
done; done
