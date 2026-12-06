"""Task execution without owning a framework's algorithm or scores."""
from .client import TaskClient, TaskError, Ticket

__all__ = ["TaskClient", "TaskError", "Ticket"]
