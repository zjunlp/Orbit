"""One integration boundary: Orbit executes and grades a benchmark evaluation."""
from .client import EvaluationClient, EvaluationError, EvaluationRejected, EvaluationConflict, Ticket
from .protocol import source_digest, snapshot

__all__ = ["EvaluationClient", "EvaluationError", "EvaluationRejected", "EvaluationConflict", "Ticket",
           "source_digest", "snapshot"]
