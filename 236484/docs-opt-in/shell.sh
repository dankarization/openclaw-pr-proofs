# Unmodified launcher (commit ea8092742212), started from a shell without and with MALLOC_ARENA_MAX=2.
D=$(cd "$(dirname "$0")" && pwd); N=${NODE:-node}; unset MALLOC_ARENA_MAX; cd $D/old
cp $D/info.js dist/entry.js
show() { "$@" > $D/s.out & p=$!; for i in $(seq 40); do [ -s $D/s.out ] && break; sleep .1; done; echo "shell pid=$p $(head -1 $D/s.out)"; kill -TERM $p; wait $p; echo "  exit $?"; }
show $N openclaw.mjs gateway run
show env MALLOC_ARENA_MAX=2 $N openclaw.mjs gateway run
cp $D/work.mjs dist/entry.js; export LAB_WORKERS=16 LAB_IDLE=4000 LAB_JS=5 LAB_ROUNDS=40
for r in 1 2 3; do
  echo "unset $r $($N --expose-gc openclaw.mjs gateway run | tail -1 | grep -oE '"wallMs":[0-9]+|"idle":\{"rss":[0-9]+' | tr '\n' ' ')"
  echo "two   $r $(MALLOC_ARENA_MAX=2 $N --expose-gc openclaw.mjs gateway run | tail -1 | grep -oE '"wallMs":[0-9]+|"idle":\{"rss":[0-9]+' | tr '\n' ' ')"
done
