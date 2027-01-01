from form_chrome import parse_printed_filing_id


def test_reads_clean_header():
    assert parse_printed_filing_id("Filing ID #20035402") == "20035402"


def test_tolerates_ocr_noise():
    # Tesseract reads the small-caps header with l/1 swaps and split digits.
    assert parse_printed_filing_id("Fil1ng lD #2003 5402\nPERIODIC") == "20035402"
    assert parse_printed_filing_id("Filing ID: 20035402") == "20035402"


def test_rejects_non_efile_ids():
    assert parse_printed_filing_id("Filing ID #9116458") is None
    assert parse_printed_filing_id("Periodic Transaction Report") is None
    assert parse_printed_filing_id(None) is None
