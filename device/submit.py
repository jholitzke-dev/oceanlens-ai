"""Prototype client. The pinned recipient descriptor must be provisioned securely."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
import time
import urllib.parse
import urllib.request
import uuid

from cryptography.hazmat.primitives.asymmetric.mlkem import MLKEM768PublicKey
from cryptography.hazmat.primitives.hpke import AEAD, KDF, KEM, Suite

SUITE = "HPKE-MLKEM768-HKDFSHA256-AES256GCM-v1"


def encrypt_submission(descriptor, observation, token, target="sensors", sent_at=None, message_id=None):
    if descriptor.get("version") != 1 or descriptor.get("suite") != SUITE:
        raise ValueError("Unsupported recipient configuration")
    public_key = base64.b64decode(descriptor["public_key"], validate=True)
    key_id = hashlib.sha256(public_key).hexdigest()
    if key_id != descriptor["key_id"]:
        raise ValueError("Recipient fingerprint mismatch")
    if target not in ("sensors", "satellites") or not token:
        raise ValueError("Target and device credentials are required")
    message = {
        "version": 1, "target": target, "token": token, "observation": observation,
        "sent_at": int(time.time() * 1000) if sent_at is None else sent_at,
        "message_id": str(uuid.uuid4()) if message_id is None else message_id,
    }
    plaintext = json.dumps(message, separators=(",", ":"), allow_nan=False).encode()
    if len(plaintext) > 32768:
        raise ValueError("Submission exceeds 32 KiB")
    suite = Suite(KEM.MLKEM768, KDF.HKDF_SHA256, AEAD.AES_256_GCM)
    sealed = suite.encrypt(plaintext, MLKEM768PublicKey.from_public_bytes(public_key),
                           info=f"oceanlens/device-submission/v1/{key_id}".encode())
    split = KEM.MLKEM768.enc_length()
    return {"version": 1, "suite": SUITE, "key_id": key_id,
            "enc": base64.b64encode(sealed[:split]).decode(),
            "ciphertext": base64.b64encode(sealed[split:]).decode()}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("Redirect refused")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", required=True)
    parser.add_argument("--key-file", type=Path, required=True)
    parser.add_argument("--reading", type=Path, required=True)
    parser.add_argument("--target", choices=("sensors", "satellites"), default="sensors")
    args = parser.parse_args()
    url = urllib.parse.urlsplit(args.server)
    if url.scheme != "https" or not url.hostname or url.username or url.password or url.query or url.fragment or url.path not in ("", "/"):
        raise ValueError("Server must be a bare HTTPS origin")
    envelope = encrypt_submission(json.loads(args.key_file.read_text()), json.loads(args.reading.read_text()),
                                  os.environ["OCEANLENS_INGEST_TOKEN"], args.target)
    request = urllib.request.Request(args.server.rstrip("/") + "/api/oceanlens/encrypted",
                                    json.dumps(envelope).encode(), {"Content-Type": "application/json"}, method="POST")
    with urllib.request.build_opener(NoRedirect).open(request, timeout=30) as response:
        result = json.load(response)
        if response.status != 201 or result.get("accepted") is not True:
            raise ValueError("Submission was not accepted")
    print("Submission accepted")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("Submission failed. Check configuration, credentials and server status.", file=sys.stderr)
        sys.exit(1)
