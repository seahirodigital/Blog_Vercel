#!/usr/bin/env python3
"""Muse の安全な保管領域から環境変数に渡されたキーで、記事確認と予約を行う。"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request


def main():
    parser = argparse.ArgumentParser(description="Blog Vercel の Muse 向け予約 API")
    parser.add_argument("--account", default="blog_main", choices=("blog_main", "cookie", "taishi"))
    parser.add_argument("--folder", default="", help="記事ルート内のフォルダ名。直下は空欄")
    commands = parser.add_subparsers(dest="command", required=True)
    listing = commands.add_parser("articles")
    listing.add_argument("--limit", type=int, default=30)
    commands.add_parser("reservations")
    schedule = commands.add_parser("schedule")
    schedule.add_argument("--request-id", required=True)
    schedule.add_argument("--item", action="append", required=True, help="記事ID=タイムゾーン付き日時。間隔指定時は記事IDのみ")
    schedule.add_argument("--start-at", help="間隔指定の開始日時")
    schedule.add_argument("--interval-minutes", type=int, help="間隔の分数")
    cancel = commands.add_parser("cancel")
    cancel.add_argument("--reservation-id", required=True)
    args = parser.parse_args()
    key = os.environ.get("MUSE_API_KEY", "")
    if not key:
        parser.error("Secure Vault から MUSE_API_KEY を環境変数に渡してください")

    resource = "articles" if args.command == "articles" else "reservations"
    query = {"resource": resource, "account": args.account}
    payload = None
    method = "GET"
    if args.command == "articles":
        query.update({"folderPath": args.folder, "status": "candidate", "limit": str(args.limit)})
    elif args.command == "schedule":
        method = "POST"
        items = []
        for raw in args.item:
            article_id, separator, when = raw.partition("=")
            item = {"articleId": article_id}
            if separator:
                item["publishAt"] = when
            items.append(item)
        payload = {"requestId": args.request_id, "noteTarget": args.account, "folderPath": args.folder, "items": items}
        if args.start_at or args.interval_minutes:
            payload.update({"startAt": args.start_at, "intervalMinutes": args.interval_minutes})
    elif args.command == "cancel":
        method = "DELETE"
        payload = {"noteTarget": args.account, "reservationId": args.reservation_id}
    url = "https://blog-vercel-dun.vercel.app/api/muse?" + urllib.parse.urlencode(query)
    request = urllib.request.Request(
        url, method=method,
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None,
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        try:
            result = json.load(error)
        except (ValueError, UnicodeDecodeError):
            result = {"success": False, "error": "API 呼び出しに失敗しました", "status": error.code}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    except urllib.error.URLError as error:
        print(json.dumps({"success": False, "error": str(error.reason)}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get("success") else 1


if __name__ == "__main__":
    sys.exit(main())
