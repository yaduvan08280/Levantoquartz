Fonts a custom report can be set in (server/src/reports/custom.ts), besides the
three every PDF reader has (helvetica, times, courier).

To add one, put two TrueType files here, named Family-Regular.ttf and
Family-Bold.ttf, and restart the server: it can then be asked for by name.

Lora, Montserrat, Open Sans, Playfair Display and Poppins are licensed under the
SIL Open Font License 1.1 (https://openfontlicense.org); Roboto under the Apache
License 2.0. Both allow them to be bundled and embedded in the PDFs. The files
are the static Regular (400) and Bold (700) cuts as published by Google Fonts.
