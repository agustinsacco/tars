#!/usr/bin/env bash
# Throwaway certificates for the phone app tests: one test authority and two host certificates.
# Usage: phone-certs.sh <empty folder> <IP address the phone uses>
set -euo pipefail
umask 077
folder=${1:?folder}
address=${2:?address}
mkdir -p "$folder"
cd "$folder"
openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj '/CN=Tars phone test authority' \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout ca.key -out ca.pem 2>/dev/null
for name in first second; do
    openssl req -newkey rsa:2048 -nodes -subj "/CN=$address" -keyout "$name.key" -out "$name.csr" 2>/dev/null
    openssl x509 -req -in "$name.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -days 6 -out "$name.pem" \
        -extfile <(printf 'subjectAltName=IP:%s\nextendedKeyUsage=serverAuth\n' "$address") 2>/dev/null
done
rm -f ca.key ./*.csr
