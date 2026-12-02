#!/usr/bin/env bash
# Run the test suite against every SQL database Understudy has an adapter for,
# each in a throwaway Docker container. MongoDB is `npm run test:mongo`, SQLite
# `npm test`. Needs Docker; the first run pulls the images (Oracle's is ~1 GB).
#
#   scripts/test-databases.sh                  all of them
#   scripts/test-databases.sh postgres mysql   some
#   KEEP=1 scripts/test-databases.sh           leave the containers running
#   FILES=test/queries.test.ts scripts/test-databases.sh   one test file
set -uo pipefail
cd "$(dirname "$0")/.."

url() {
  case $1 in
    postgres)  echo "postgres://postgres:test@localhost:55432/postgres" ;;
    mysql)     echo "mysql://root:test@localhost:53306/ustest?allowPublicKeyRetrieval=true" ;;
    mariadb)   echo "mariadb://root:test@localhost:53307/ustest" ;;
    sqlserver) echo "sqlserver://sa:Test_pass123@localhost:51433/master?trustServerCertificate=true" ;;
    oracle)    echo "oracle://system:test@localhost:51521/FREEPDB1" ;;
    *) echo "unknown database: $1 (postgres mysql mariadb sqlserver oracle)" >&2; exit 2 ;;
  esac
}

start() {
  docker start "us-$1" >/dev/null 2>&1 && return
  case $1 in
    postgres)  docker run -d --name us-postgres -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:17 ;;
    mysql)     docker run -d --name us-mysql -e MYSQL_ROOT_PASSWORD=test -e MYSQL_DATABASE=ustest -p 53306:3306 mysql:8.0 ;;
    mariadb)   docker run -d --name us-mariadb -e MARIADB_ROOT_PASSWORD=test -e MARIADB_DATABASE=ustest -p 53307:3306 mariadb:11 ;;
    sqlserver) docker run -d --name us-sqlserver --platform linux/amd64 -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD=Test_pass123 -p 51433:1433 mcr.microsoft.com/mssql/server:2022-latest ;;
    oracle)    docker run -d --name us-oracle -e ORACLE_PASSWORD=test -p 51521:1521 gvenzl/oracle-free:23-slim ;;
  esac >/dev/null
}

# Ready when a trivial query through Understudy's own adapter answers.
ready() {
  for _ in $(seq 1 90); do
    UNDERSTUDY_DB="$(url "$1")" node --import tsx --input-type=module -e "
      const db = await import('./src/store/db.ts'); await (await db.connect()).serverInfo(); await db.close();" >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}

failed=()
for one in ${@:-postgres mysql mariadb sqlserver oracle}; do
  url "$one" >/dev/null || exit 2
  {
    echo "== $one"
    start "$one"
    if ! ready "$one"; then echo "$one never became ready"; failed+=("$one"); continue; fi

    UNDERSTUDY_DB="$(url "$one")" node --import tsx --import ./test/setup.ts --test ${FILES:-test/*.test.ts} 2>&1 \
      | tee "/tmp/understudy-test-$one.log" | grep -E '^not ok|^# (pass|fail|skipped)'
    grep -q '^# fail 0' "/tmp/understudy-test-$one.log" || failed+=("$one")
    [ -n "${KEEP:-}" ] || docker stop "us-$one" >/dev/null
  }
done

if [ ${#failed[@]} -gt 0 ]; then echo "FAILED: ${failed[*]} (logs in /tmp/understudy-test-<db>.log)"; exit 1; fi
echo "all passed"
