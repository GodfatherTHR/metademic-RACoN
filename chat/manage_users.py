#!/usr/bin/env python3
"""Manage RACoN web chat accounts.

Commands:
  list                 List accounts and linked sign-in methods.
  show EMAIL           Show one account with sessions/chats/memories counts.
  revoke EMAIL         Sign the account out everywhere without deleting chats.
  delete EMAIL --yes   Delete the account and all of its data.
"""
from __future__ import annotations

import argparse
import sys
from typing import Optional

from sqlalchemy import func, select

from db import (
    WebChatConversation,
    WebChatSession,
    WebChatUser,
    WebChatUserMemory,
    session_scope,
)
from security import new_session_token, normalise_email


def _find_user(db, email: str) -> Optional[WebChatUser]:
    return db.execute(
        select(WebChatUser).where(WebChatUser.email == normalise_email(email))
    ).scalar_one_or_none()


def _providers(user: WebChatUser) -> str:
    providers = []
    if user.google_sub:
        providers.append("google")
    if user.password_hash:
        providers.append("password")
    return "+".join(providers) or "none"


def cmd_list(_: argparse.Namespace) -> int:
    with session_scope() as db:
        users = db.execute(
            select(WebChatUser).order_by(WebChatUser.created_at)
        ).scalars().all()
        conv_counts = dict(
            db.execute(
                select(WebChatConversation.user_id, func.count(WebChatConversation.id))
                .group_by(WebChatConversation.user_id)
            ).all()
        )
        if not users:
            print("No web chat accounts yet.")
            return 0
        print(f"{'EMAIL':38} {'NAME':20} {'SIGN-IN':16} {'CHATS':>5}  LAST LOGIN")
        for user in users:
            last = user.last_login_at.strftime("%Y-%m-%d %H:%M UTC") if user.last_login_at else "-"
            print(
                f"{user.email[:38]:38} {(user.display_name or '-')[:20]:20} "
                f"{_providers(user):16} {conv_counts.get(user.id, 0):>5}  {last}"
            )
    return 0


def cmd_show(args: argparse.Namespace) -> int:
    with session_scope() as db:
        user = _find_user(db, args.email)
        if user is None:
            print(f"No account for {normalise_email(args.email)}", file=sys.stderr)
            return 1
        sessions = db.execute(
            select(func.count(WebChatSession.id)).where(
                WebChatSession.user_id == user.id
            )
        ).scalar_one()
        conversations = db.execute(
            select(func.count(WebChatConversation.id)).where(
                WebChatConversation.user_id == user.id
            )
        ).scalar_one()
        memories = db.execute(
            select(func.count(WebChatUserMemory.id)).where(
                WebChatUserMemory.user_id == user.id
            )
        ).scalar_one()
        print(f"Email:        {user.email}")
        print(f"Name:         {user.display_name or '-'}")
        print(f"User ID:      {user.id}")
        print(f"Sign-in:      {_providers(user)}")
        print(f"Google sub:   {user.google_sub or '-'}")
        print(f"Created:      {user.created_at.isoformat() if user.created_at else '-'}")
        print(f"Last login:   {user.last_login_at.isoformat() if user.last_login_at else '-'}")
        print(f"Sessions:     {sessions}")
        print(f"Chats:        {conversations}")
        print(f"Memories:     {memories}")
    return 0


def cmd_revoke(args: argparse.Namespace) -> int:
    with session_scope() as db:
        user = _find_user(db, args.email)
        if user is None:
            print(f"No account for {normalise_email(args.email)}", file=sys.stderr)
            return 1
        sessions = db.execute(
            select(WebChatSession).where(WebChatSession.user_id == user.id)
        ).scalars().all()
        for session in sessions:
            session.token_hash = new_session_token()[1]
        count = len(sessions)
    print(f"Signed out {count} session(s) for {user.email}. Chats were kept.")
    return 0


def cmd_delete(args: argparse.Namespace) -> int:
    with session_scope() as db:
        user = _find_user(db, args.email)
        if user is None:
            print(f"No account for {normalise_email(args.email)}", file=sys.stderr)
            return 1
        conversations = db.execute(
            select(func.count(WebChatConversation.id)).where(
                WebChatConversation.user_id == user.id
            )
        ).scalar_one()
        memories = db.execute(
            select(func.count(WebChatUserMemory.id)).where(
                WebChatUserMemory.user_id == user.id
            )
        ).scalar_one()
        email = user.email
        if not args.yes:
            print(
                f"Would delete {email} with {conversations} chat(s) and "
                f"{memories} memory item(s). Re-run with --yes to confirm."
            )
            return 2
        db.delete(user)
    print(
        f"Deleted {email} and its {conversations} chat(s), {memories} memory item(s), "
        "and active sessions."
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Manage RACoN web chat accounts")
    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="List accounts")
    p_list.set_defaults(func=cmd_list)

    p_show = sub.add_parser("show", help="Show one account")
    p_show.add_argument("email")
    p_show.set_defaults(func=cmd_show)

    p_revoke = sub.add_parser("revoke", help="Sign an account out everywhere")
    p_revoke.add_argument("email")
    p_revoke.set_defaults(func=cmd_revoke)

    p_delete = sub.add_parser("delete", help="Delete an account and its data")
    p_delete.add_argument("email")
    p_delete.add_argument("--yes", action="store_true", help="Confirm deletion")
    p_delete.set_defaults(func=cmd_delete)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
