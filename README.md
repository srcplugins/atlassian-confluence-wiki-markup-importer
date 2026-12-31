# Wiki Markup Importer for Confluence

[![Check](https://github.com/srcplugins/atlassian-confluence-wiki-markup-importer/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/srcplugins/atlassian-confluence-wiki-markup-importer/actions/workflows/check.yml?query=branch%3Amain)

**Native Confluence pages from your wiki markup.**

Turn Confluence wiki markup into an editable child page, or add it to the page you're on. Preview the formatting and see which macros, mentions and attachments need attention before anything changes.

[Watch the demo](https://youtu.be/b7EVedBD9P4) · [Atlassian Marketplace](https://marketplace.atlassian.com/apps/4063409594/wiki-markup-importer-for-confluence) · [Website](https://srcplugins.com/plugins/atlassian/wiki-markup-importer-for-confluence/)

## Features

- **Start from a page.** Open **More actions (•••) → Apps → Import wiki markup** on the page you want to import into, or to add a child page to. From a space overview, that is the space's home page.
- **Choose where it goes.** **New child page** (the default), **Add to the end of this page**, or **Replace this page's content**. From a space overview, replacing the home page's content isn't offered.
- **Preview the conversion.** For a new page, enter a unique title (up to 255 characters). Paste the markup and select **Preview**. Check the destination and formatting. Changing any input clears the preview. When you add to a page, the preview shows the added part. When you replace, the current version stays in the page history.
- **Review conversion warnings.** Confluence converts 19 supported macros, including code, info and expand. Unsupported macros stay as text, legacy user names become plain text and attachments become named placeholders. Warnings let you decide whether to edit the markup or proceed.
- **Create or update the page.** **Create page** publishes one child page under your account. **Add to page** and **Replace content** publish the page's next version. If the page changed after your preview, nothing is written and you preview again. If someone has unpublished edits on the page, the preview warns that the update can overwrite them. If Confluence can't confirm the result, use **Check again**, or look in the page tree or page history, before you import again. Until a check settles it, the dialog offers no second write.

Imports work from pages in global and personal Confluence Cloud spaces. Blog posts and live docs cannot start an import. Each import accepts up to 400 KB of wiki markup and a converted page of up to 4.5 MB. When you add to a page, the 4.5 MB applies to the whole page with the markup added. Dense tables can reach the output limit first.

## Changes to Confluence

Installation adds **Import wiki markup** to the More actions menu. Preview changes nothing. **Create page** adds one child page with the parent's view restrictions. **Add to page** and **Replace content** save a new version of the page you started from, under your name, with a version comment that names the app and the change, followed by the first 8 characters of a fingerprint (SHA-256) of the new content, which identify the import, such as "Wiki Markup Importer: added wiki markup at the end (import 3f9a2c1d)"; if someone has unpublished edits on that page, the update can overwrite them, and the preview warns you first. Confluence notifies the people a new page mentions, as for any page you create. No other page changes, and imported content stays editable after uninstall.

## Permissions

The importer runs as you. A new page needs view access to the parent page and **Add pages** permission in its space. Adding to or replacing a page needs permission to edit that page. The importer checks the destination, your permissions and the title again just before it writes.

| Scope | Purpose |
| --- | --- |
| `read:confluence-content.all` | Convert the markup with Confluence's own wiki markup converter, as you. |
| `read:page:confluence` | Read the page you start from, its unpublished draft and its history, and check whether the title is already taken. |
| `read:space:confluence` | Check that you can add pages to the space. |
| `write:page:confluence` | Create the new page, or update the page you start from, as you. |

## Data

The app has no storage of its own. Confluence processes the title and markup and keeps each page you create or update in its version history. The app declares no external network access and logs no content. Put external images on their own line to preserve them. Imported images load from their original hosts when viewed.

## Support

For questions, bug reports, or feature requests, email **support@srcplugins.com** or open an issue on [**GitHub**](https://github.com/srcplugins/atlassian-confluence-wiki-markup-importer/issues).

## License

Licensed under the [Apache License 2.0](LICENSE.md).

Third-party components and licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
