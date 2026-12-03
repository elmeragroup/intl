# CatalogMissing

A configured locale's catalog does not exist.

## What it means

`elmera-intl.json` lists the locale, and `catalogs` names its PO, but there is no file at that path.

## Why it fails

Every configured locale needs a catalog: the host compiles it for the locale's pages, and `check` cannot judge translations that are not there.

## Fix

Run `elmera-intl extract`, which writes the catalog with every message untranslated, then translate it. If the locale should not be configured, remove it from `locales`.
